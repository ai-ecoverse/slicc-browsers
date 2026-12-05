use super::page::{Capture, Partition, Rect, Viewport};
use serde_json::Value;

const INVALID: &str = "reply.unprojectable";

struct Transform {
    x: f64,
    y: f64,
    scale: f64,
    document: bool,
}

fn num(v: &Value, key: &str) -> Option<f64> {
    v.get(key)?.as_f64().filter(|n| n.is_finite())
}

fn positive(n: f64) -> bool {
    n.is_finite() && n > 0.0
}

impl Transform {
    fn screenshot(p: &Value, v: &Viewport) -> Option<Self> {
        let surface = match p.get("fromSurface") {
            Some(b) => b.as_bool()?,
            None => true,
        };
        let document = surface
            && match p.get("captureBeyondViewport") {
                Some(b) => b.as_bool()?,
                None => false,
            };
        let (x, y, scale) = if let Some(clip) = p.get("clip").filter(|_| surface) {
            if !positive(num(clip, "width")?) || !positive(num(clip, "height")?) {
                return None;
            }
            let (mut x, mut y) = (num(clip, "x")?, num(clip, "y")?);
            if !document {
                x -= v.scroll_offset_x?;
                y -= v.scroll_offset_y?;
            }
            (x, y, v.device_scale_factor * num(clip, "scale")?)
        } else {
            let scale = v.page_scale_factor? * if surface { v.device_scale_factor } else { 1.0 };
            (v.offset_x?, v.offset_y?, scale)
        };
        (x.is_finite() && y.is_finite() && positive(scale)).then_some(Self {
            x,
            y,
            scale,
            document,
        })
    }

    fn cast(p: &Value, v: &Viewport, metadata: Option<&Value>) -> Option<Self> {
        let zoom = v.page_scale_factor?;
        let top = v.offset_top?;
        if !positive(zoom) || !top.is_finite() || top < 0. {
            return None;
        }
        if let Some(m) = metadata {
            for (key, expected) in [
                ("deviceWidth", v.width),
                ("deviceHeight", v.height),
                ("pageScaleFactor", zoom),
                ("offsetTop", top),
                ("scrollOffsetX", v.scroll_offset_x?),
                ("scrollOffsetY", v.scroll_offset_y?),
            ] {
                if num(m, key)? != expected {
                    return None;
                }
            }
        }
        let mut scale = v.device_scale_factor;
        for (key, size) in [("maxWidth", v.width), ("maxHeight", v.height)] {
            if let Some(max) = p.get(key) {
                scale = scale.min(max.as_u64().filter(|n| *n > 0)? as f64 / size);
            }
        }
        let scale = scale * zoom;
        positive(scale).then_some(Self {
            x: 0.,
            y: -top / zoom,
            scale,
            document: false,
        })
    }

    fn apply(&self, rect: &Rect) -> Option<Rect> {
        if !rect.valid() {
            return None;
        }
        let output = Rect {
            x: (rect.x - self.x) * self.scale,
            y: (rect.y - self.y) * self.scale,
            width: rect.width * self.scale,
            height: rect.height * self.scale,
        };
        output.valid().then_some(output)
    }
}

impl Partition<'_> {
    pub(super) fn mask(
        &self,
        method: &str,
        params: &Value,
        metadata: Option<&Value>,
    ) -> Result<Vec<Rect>, &'static str> {
        if self.missing_placement()
            || self.unplaced_child
            || (self.failed_child_present() && self.frames.values().any(|f| !self.complete_path(f)))
        {
            return Err(INVALID);
        }
        let blank = || {
            self.frames
                .values()
                .filter(|p| !p.foreign_extension && p.capture() == Capture::Blank)
        };
        let needed = blank().next().is_some();
        if method == "Page.printToPDF" && needed {
            return Err("resource.protected");
        }
        if !needed && method != "Page.screencastFrame" {
            return Ok(vec![]);
        }
        let viewport = self
            .viewport
            .filter(|v| positive(v.width) && positive(v.height) && positive(v.device_scale_factor))
            .ok_or(INVALID)?;
        let transform = match method {
            "Page.captureScreenshot" => Transform::screenshot(params, viewport),
            "HeadlessExperimental.beginFrame"
                if params["screenshot"].is_object()
                    && params["screenshot"]
                        .get("format")
                        .is_none_or(|f| f == "png")
                    && viewport.page_scale_factor == Some(1.0)
                    && viewport.offset_x == Some(0.)
                    && viewport.offset_y == Some(0.) =>
            {
                Transform::screenshot(&Value::Null, viewport)
            }
            "Page.startScreencast" => Transform::cast(params, viewport, None),
            "Page.screencastFrame" if params.is_object() => {
                Transform::cast(params, viewport, Some(metadata.ok_or(INVALID)?))
            }
            _ => None,
        }
        .ok_or(INVALID)?;
        let mut rects = vec![];
        for p in blank() {
            let rect = if transform.document {
                p.document_box
            } else {
                p.facts.bounds.as_ref()
            };
            let output = transform.apply(rect.ok_or(INVALID)?).ok_or(INVALID)?;
            if output.width > 0. && output.height > 0. {
                rects.push(output)
            }
        }
        Ok(rects)
    }
}
