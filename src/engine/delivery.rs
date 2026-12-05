use super::dispatch::{keys, same, text, Command, Proof};
use super::reply::NormalizedReply;
use serde_json::{json, Value};

fn fields(v: &Value, names: &str) -> Option<Value> {
    let mut out = serde_json::Map::new();
    for name in names.split_whitespace() {
        let key = name.trim_end_matches('?');
        if let Some(value) = v.get(key) {
            out.insert(key.to_owned(), value.clone());
        } else if !name.ends_with('?') {
            return None;
        }
    }
    Some(Value::Object(out))
}

impl Proof<'_, '_> {
    fn cache_entry(&self, cache: &Value, scope: &Value) -> Option<Value> {
        let key = text(cache, "storageKey")?;
        let origin = text(cache, "securityOrigin")?;
        let matches_scope = match text(scope, "storageKey") {
            Some(expected) => key == expected,
            None => scope["securityOrigin"] == origin && key.strip_suffix('/') == Some(origin),
        };
        if !matches_scope
            || self.engine.storage_key(key).protected
            || !self.ordinary_origin(&cache["securityOrigin"])
            || key.split('^').next()?.strip_suffix('/') != Some(origin)
            || cache["storageBucket"].get("name") != scope.get("name")
        {
            return None;
        }
        let mut entry = json!({
            "cacheId": text(cache, "cacheId")?, "securityOrigin": origin,
            "storageKey": key, "cacheName": cache["cacheName"].as_str()?
        });
        if let Some(bucket) = cache.get("storageBucket") {
            if !same(bucket, cache, "storageKey")
                || bucket.get("name").is_some_and(|v| !v.is_string())
            {
                return None;
            }
            entry["storageBucket"] = fields(bucket, "storageKey name?")?;
        }
        Some(entry)
    }

    pub(super) fn deliver(&self, f: &NormalizedReply) -> Option<Value> {
        f.observed.as_ref()?;
        let Command::Allow {
            reply_filter: Some(filter),
        } = self.admit(&f.method, &f.params)
        else {
            return None;
        };
        let v = &f.result;
        let p = &f.params;
        Some(match filter {
            "ack" => json!({}),
            "networkRuleIds" if super::sealed::rule_ids(p, v) => v.clone(),
            "layout" => {
                let mut result = serde_json::Map::new();
                for (k, shape) in [
                    ("LayoutViewport", "pageX pageY clientWidth clientHeight"),
                    (
                        "VisualViewport",
                        "offsetX offsetY pageX pageY clientWidth clientHeight scale zoom?",
                    ),
                    ("ContentSize", "x y width height"),
                ] {
                    let mut legacy = k.to_owned();
                    legacy.get_mut(..1)?.make_ascii_lowercase();
                    for key in [legacy, format!("css{k}")] {
                        if let Some(raw) = v.get(&key) {
                            let m = fields(raw, shape)?;
                            if !m.as_object()?.values().all(Value::is_number) {
                                return None;
                            }
                            result.insert(key, m);
                        }
                    }
                }
                if result.is_empty() {
                    return None;
                }
                Value::Object(result)
            }
            "dom" | "flat" => self.dom(v, filter == "flat")?,
            "snapshot" => self.snapshot(v)?,
            "ax" => self.ax(v, f.method == "Accessibility.getRootAXNode")?,
            "node" => {
                let n = &v["node"];
                let id = n["backendNodeId"].as_u64().filter(|i| *i > 0)?;
                let mut node = json!({"backendNodeId":id});
                if let Some(frame) = text(n, "frameId")
                    .and_then(|id| self.page.frames.get(id))
                    .filter(|p| !p.class.protected)
                {
                    node["frameId"] = json!(frame.facts.id);
                }
                json!({"node":node})
            }
            "world" => {
                json!({"executionContextId":v["executionContextId"].as_u64().filter(|i|*i>0)?})
            }
            "ready" => {
                let r = &v["result"];
                let data = r.get("value")?;
                let valid = match text(p, "expression")? {
                    "0" => data.as_f64() == Some(0.0),
                    "document.readyState" => {
                        matches!(data.as_str(), Some("loading" | "interactive" | "complete"))
                    }
                    _ => data
                        .as_str()
                        .is_some_and(|s| s.is_empty() || !self.engine.url(s)),
                };
                if !valid || v.get("exceptionDetails").is_some() {
                    return None;
                }
                json!({"result":{"type": if data.is_string(){"string"} else {"number"},"value":data}})
            }
            "rootRemote" | "remote" => {
                let r = v.get("result")?;
                r.get("type")?.as_str()?;
                fields(v, "result exceptionDetails?")?
            }
            "properties" => {
                let mut descriptors = vec![];
                for d in v["result"].as_array()? {
                    let name = d["name"].as_str()?;
                    if name == "length"
                        || name
                            .parse::<u32>()
                            .ok()
                            .is_some_and(|n| n.to_string() == name)
                    {
                        let mut row = fields(d, "name configurable enumerable writable? isOwn?")?;
                        let value = d.get("value")?;
                        let mut data = fields(
                            value,
                            "type subtype? value? unserializableValue? description?",
                        )?;
                        if value["subtype"] == "node" {
                            if let Some(id) = text(value, "objectId") {
                                data["objectId"] = json!(id);
                            }
                        }
                        row["value"] = data;
                        descriptors.push(row);
                    }
                }
                json!({"result":descriptors})
            }
            "navigate" => {
                let frame = &self.facts["frame"];
                if !same(frame, v, "frameId") {
                    return None;
                }
                fields(v, "frameId loaderId? isDownload?")?
            }
            "storageKey" => {
                let key = text(v, "storageKey")?;
                if self.engine.storage_key(key).protected {
                    return None;
                }
                fields(v, "storageKey")?
            }
            "history" => {
                let entries = v["entries"].as_array()?;
                let current = usize::try_from(v["currentIndex"].as_u64()?).ok()?;
                let mut kept = vec![];
                let mut index = None;
                let sealed = self
                    .page
                    .root
                    .and_then(|id| self.page.frames.get(id))
                    .filter(|p| p.class.sealed);
                for (i, entry) in entries.iter().enumerate() {
                    if let Some(p) = sealed.filter(|_| i == current) {
                        let mut row = fields(entry, "id url userTypedURL title transitionType")?;
                        row["url"] = json!(p.origin());
                        row["userTypedURL"] = json!(p.origin());
                        row["title"] = json!("");
                        index = Some(kept.len());
                        kept.push(row);
                        continue;
                    }
                    if self.engine.url(text(entry, "url")?)
                        || text(entry, "userTypedURL").is_some_and(|s| self.engine.url(s))
                    {
                        continue;
                    }
                    if current == i {
                        index = Some(kept.len())
                    }
                    kept.push(fields(entry, "id url userTypedURL title transitionType")?);
                }
                json!({"currentIndex":index?,"entries":kept})
            }
            "window" => {
                let bounds = fields(v.get("bounds")?, "left? top? width? height? windowState?")?;
                if f.method == "Browser.getWindowForTarget" {
                    json!({"windowId":v["windowId"].as_i64()?,"bounds":bounds})
                } else {
                    json!({"bounds":bounds})
                }
            }
            "body" if f.method == "Network.getRequestPostData" => fields(v, "postData")?,
            "body" => fields(v, "body base64Encoded")?,
            "stream" => fields(v, "data eof base64Encoded?")?,
            "scoped" => match f.method.as_str() {
                "DOMStorage.getDOMStorageItems" => fields(v, "entries")?,
                "IndexedDB.getMetadata" => fields(v, "entriesCount keyGeneratorValue")?,
                "IndexedDB.requestData" => fields(v, "objectStoreDataEntries hasMore")?,
                "IndexedDB.requestDatabaseNames" => fields(v, "databaseNames")?,
                "IndexedDB.requestDatabase" => fields(v, "databaseWithObjectStores")?,
                "CacheStorage.requestCacheNames" => {
                    let scope = p.get("storageBucket").unwrap_or(p);
                    let caches: Vec<_> = v["caches"]
                        .as_array()?
                        .iter()
                        .filter_map(|cache| self.cache_entry(cache, scope))
                        .collect();
                    json!({"caches": caches})
                }
                "CacheStorage.requestCachedResponse" => fields(v, "response")?,
                "CacheStorage.requestEntries" => fields(v, "cacheDataEntries returnCount")?,
                "FileSystem.getDirectory" => fields(v, "directory")?,
                "Storage.getUsageAndQuota" => {
                    fields(v, "usage quota overrideActive? usageBreakdown")?
                }
                _ if keys(v, "") => json!({}),
                _ => return None,
            },
            _ => return None,
        })
    }
}
