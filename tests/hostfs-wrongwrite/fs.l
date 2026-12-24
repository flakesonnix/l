module std.fs;
pub extern int fs_open(string path);
pub extern int fs_read_byte(int handle);
pub extern void fs_write_string(int handle);
pub extern int fs_close(int handle);
pub extern int fs_exists(string path);
