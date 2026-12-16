// The worker as the hosted edition runs it: a signed-in user calls as the admin of their own
// buckets. Tests only; here the user is named by a header instead of a session.
import { Bucket, handleRequest, ownerAdmin, Registry } from "../src/index";

export { Bucket, Registry };

export default {
  fetch(request: Request, env: Parameters<typeof handleRequest>[1]) {
    const owner = request.headers.get("x-test-owner");
    const legacy = request.headers.get("x-test-legacy-owner");
    if (legacy) return handleRequest(request, env, { kind: "admin", owner: legacy });
    if (!owner) return handleRequest(request, env);
    return handleRequest(request, env, ownerAdmin(owner), { dashboard: { who: `${owner}@example.com`, signIn: "/signin", signOut: "/signout", limit: 100 } });
  },
};
