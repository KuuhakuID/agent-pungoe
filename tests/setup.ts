import { afterEach } from "vitest";
import { resetRouteHealthRuntimeForTests } from "../src/core/routeHealthRuntime";

/**
 * Route health is process-wide by design; tests must not inherit quarantine from an
 * earlier test that happened to use the same provider/model ids.
 */
afterEach(() => {
  resetRouteHealthRuntimeForTests();
});
