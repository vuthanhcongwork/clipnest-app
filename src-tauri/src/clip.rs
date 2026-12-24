// What a clipboard capture or paste carries, shared by both systems.
pub enum Content {
    Files(Vec<String>),
    Text(String, Option<String>),
    // PNG data with its pixel size.
    Image(Vec<u8>, isize, isize),
}
