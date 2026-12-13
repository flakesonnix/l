module app.greeting;

pub let name: string = "L";
let welcome: string = "Hello from L";

pub let greet = fn(recipient: string): string =>
    if recipient == name then welcome else recipient;
