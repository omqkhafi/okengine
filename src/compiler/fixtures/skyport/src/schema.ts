import { schema, t, table } from "okmodel/pg";

export const bookings = table("bookings", {
  id: t.text().primaryKey(),
  userId: t.text(),
  status: t.text(),
});
export const tickets = table("tickets", { id: t.text().primaryKey(), urgency: t.text() });

export const appSchema = schema({ tables: [bookings, tickets], casing: "snake" });
