import { store } from "okengine";
import { appSchema } from "./schema.ts";

export const db = store.sql("db", { schema: appSchema });
