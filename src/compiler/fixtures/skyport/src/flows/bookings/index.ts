import { on, flow, http } from "okengine";
import { db } from "../../core.ts";
import { book, member } from "../../gates.ts";
import { orderPlaced, seatFeed } from "./signals.ts";

const BookingIn = { name: "BookingIn" };
const BookingOut = { name: "BookingOut" };
const FlightFull = { name: "FlightFull" };

// Padding so `flow(` lands on line 18 (spec excerpt source path).
void 0;
void 0;
void 0;
void 0;

export const create = on(
  http
    .post("/bookings", {
      in: BookingIn,
      out: BookingOut,
      errors: { FlightFull },
    })
    .gate(book),
  flow("bookings.create", {
    slo: { availability: "99.9%", latency: { p99: "200ms" } },
    plane: "user",
    do: async (input, fx) => {
      const left = await fx.store(db).bookings.one({ where: { id: input.id } });
      if (!left) return fx.fail("FlightFull", {});
      await fx.store(db).bookings.insert(input);
      await fx.emit(orderPlaced, { id: "1" });
      await fx.emit(seatFeed, {});
      return { id: fx.id() };
    },
  }),
);

export const mine = on(
  http.get("/bookings").gate(member),
  flow("bookings.mine", {
    do: (_, fx) => fx.store(db).bookings.find({ where: { userId: fx.auth.userId }, limit: 50 }),
  }),
);

export const getBooking = flow("bookings.getBooking", {
  do: ({ id }, fx) => fx.store(db).bookings.one({ where: { id } }),
});

export const refundBooking = flow("bookings.refundBooking", {
  do: async ({ id }, fx) => {
    await fx.store(db).bookings.update({ where: { id }, set: { status: "refunded" } });
    return fx.store(db).bookings.one({ where: { id } });
  },
});
