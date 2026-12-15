// The worker as the hosted edition runs it: a signed-in user calls as the admin of their own
// buckets. Tests only; here the user is named by a header instead of a session.
import { Bucket, handleRequest, Registry } from "../src/index";

export { Bucket, Registry };

export default {
  fetch(request: Request, env: Parameters<typeof handleRequest>[1]) {
    const owner = request.headers.get("x-test-owner");
    return handleRequest(request, env, owner ? { kind: "admin", owner } : undefined);
  },
};
