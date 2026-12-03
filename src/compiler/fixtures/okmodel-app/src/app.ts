import { oke, store } from "okengine";
import { appSchema } from "../db/schema.ts";

export const main = store.sql("main", { schema: appSchema });

export default oke({ name: "okmodel-fixture", stores: [main] });
