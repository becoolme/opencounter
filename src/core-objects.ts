// Binding entrypoint for a host Worker's module graph. Export these exact class names from the
// host entrypoint so Wrangler can construct the storage objects; call them only through createCore.
export { Bucket } from "./bucket";
export { Registry } from "./registry";
