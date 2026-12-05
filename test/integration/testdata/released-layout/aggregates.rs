use slicc_browsers::engine::{DispatchFacts, MeasuredPage, MeasuredReply};

fn page(p: MeasuredPage) -> MeasuredPage {
    let MeasuredPage {
        evidence,
        protected_generation,
        viewport,
        frames,
        revision,
    } = p;
    MeasuredPage {
        evidence,
        protected_generation,
        viewport,
        frames,
        revision,
    }
}

fn dispatch(d: DispatchFacts) -> DispatchFacts {
    let DispatchFacts {
        method,
        params,
        page: p,
        addressed,
        context,
    } = d;
    DispatchFacts {
        method,
        params,
        page: page(p),
        addressed,
        context,
    }
}

#[test]
fn released_aggregate_constructors_and_patterns() {
    let MeasuredReply {
        observed_generation,
        backend_error,
        method,
        params,
        result,
        page,
        observed,
        addressed,
    } = MeasuredReply::default();
    let d = dispatch(DispatchFacts {
        method,
        params,
        page,
        addressed,
        context: Default::default(),
    });
    let _ = MeasuredReply {
        observed_generation,
        backend_error,
        method: d.method,
        params: d.params,
        result,
        page: d.page,
        observed,
        addressed: d.addressed,
    };
}
