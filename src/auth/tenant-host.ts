/**
 * The tenant store `gate.auth.tenant` makes itself: in memory until boot finds
 * a SQL store. Its own module, so an app without tenants loads none of it.
 */

import { hostStore } from "./host-stores.ts";
import { createTenantStore, type TenantStore } from "./tenants.ts";

/** The app's tenant store. */
export const hostTenantStore = (): TenantStore => hostStore(createTenantStore());
