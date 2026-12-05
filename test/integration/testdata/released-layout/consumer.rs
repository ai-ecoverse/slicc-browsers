use slicc_browsers::engine::MeasuredFrame;
fn exact(v: MeasuredFrame) -> MeasuredFrame {
    let MeasuredFrame { frame, document_box, origin_read, initial_document } = v;
    MeasuredFrame { frame, document_box, origin_read, initial_document }
}
fn main() { let _ = exact(MeasuredFrame::default()); }
