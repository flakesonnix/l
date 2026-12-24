module std.fs;
pub extern int fs_open(string path);
pub extern void fs_read_byte();
pub extern int fs_write_string(int handle, string data);
pub extern int fs_close(int handle);
pub extern int fs_exists(string path);
