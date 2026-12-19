// Standalone browser entry point: serves as the deferred `<script src="/tracker.js" data-key=…>`
// tracker and initializes itself from the script tag and any queued window.opencounter calls.
import { autoInitTracker } from "./tracker";

autoInitTracker();
