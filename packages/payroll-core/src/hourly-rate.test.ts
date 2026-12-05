import { describe, it, expect } from "vitest";
import { findHourlyPairing, hourlyRateMovement, hourlyRateOf } from "./hourly-rate";
import { classifyComponent } from "./annual/classify";

/**
 * **Review PR 5.7: the rate, not the pay.**
 *
 * `checkBaseRateChange` compared base pay, so for hourly staff an hours change
 * and a mistyped rate looked identical. The rate comes from the earnings column
 * that pairs with the hours column — never from total base, which also holds
 * holiday and PTO pay whose hours are not in `Regular Hours`.
 */
describe("findHourlyPairing", () => {
  it("pairs Regular Hours with Regular Earnings on a US register", () => {
    expect(
      findHourlyPairing(
        {
          "Regular Hours": 80,
          "Overtime Hours": 7.2,
          "Regular Earnings": 2078.4,
          "Overtime Earnings": 280.58,
          "Holiday Pay": 0,
        },
        classifyComponent,
      ),
    ).toEqual({ hoursKey: "Regular Hours", earningsKey: "Regular Earnings" });
  });

  it("pairs by the stem, whatever the register calls the two halves", () => {
    expect(
      findHourlyPairing({ "Normal Hrs": 38, "Normal Pay": 1200 }, classifyComponent),
    ).toEqual({ hoursKey: "Normal Hrs", earningsKey: "Normal Pay" });
  });

  /**
   * A bare `Earnings` column is `uncategorised`, which means the product does
   * not know what it is — and an unplaced column is not something to divide by
   * hours and call a rate. The pairing needs both halves placed.
   */
  it("will not pair an unplaced earnings column", () => {
    expect(findHourlyPairing({ Hours: 38, Earnings: 1200 }, classifyComponent)).toBeNull();
  });

  /**
   * Overtime money is paid at a multiple, so dividing one by the other measures
   * the multiple rather than the rate.
   */
  it("never pairs overtime hours with overtime earnings", () => {
    expect(
      findHourlyPairing(
        { "Overtime Hours": 7.2, "Overtime Earnings": 280.58 },
        classifyComponent,
      ),
    ).toBeNull();
  });

  it("does not pair absence or leave hours", () => {
    expect(
      findHourlyPairing({ "Leave Hours": 8, "Leave Pay": 240 }, classifyComponent),
    ).toBeNull();
    expect(
      findHourlyPairing({ "Sick Hours": 8, "Sick Pay": 240 }, classifyComponent),
    ).toBeNull();
  });

  /**
   * **The Australian case, and it is deliberate.** Xero's `Ordinary Hours` is a
   * **money** column, and the only quantities on those registers are
   * `Overtime Hours` and `FTE` — so there is no rate to compute and the
   * base-pay rule is what applies.
   */
  it("finds nothing on an Australian register", () => {
    expect(
      findHourlyPairing(
        {
          "Ordinary Hours": 6059.73,
          "Overtime Hours": 4,
          FTE: 1,
          "Annual Leave Taken": 0,
        },
        classifyComponent,
      ),
    ).toBeNull();
  });

  /**
   * **`Gross Pay` is not the column that pairs with `Regular Hours`.** It is
   * the total, it is `ignore`, and its stem is "gross" rather than "regular" —
   * so dividing it by regular hours, which is what the base-pay measure
   * effectively did, is exactly the reading this rule exists to avoid.
   */
  it("finds nothing when the hours have no earnings column to pair with", () => {
    expect(
      findHourlyPairing({ "Regular Hours": 80, "Gross Pay": 2358.98 }, classifyComponent),
    ).toBeNull();
    expect(findHourlyPairing({ "Regular Hours": 80 }, classifyComponent)).toBeNull();
  });
});

describe("hourlyRateOf", () => {
  const pairing = { hoursKey: "Regular Hours", earningsKey: "Regular Earnings" };

  it("divides the paired earnings by the paired hours", () => {
    expect(
      hourlyRateOf({ "Regular Hours": 80, "Regular Earnings": 2078.4 }, pairing),
    ).toBeCloseTo(25.98, 4);
  });

  /** A period paid with no hours on it has no rate, and an infinity reads as a rise. */
  it("answers null for zero or missing hours", () => {
    expect(hourlyRateOf({ "Regular Hours": 0, "Regular Earnings": 500 }, pairing)).toBeNull();
    expect(hourlyRateOf({ "Regular Earnings": 500 }, pairing)).toBeNull();
    expect(
      hourlyRateOf({ "Regular Hours": null, "Regular Earnings": 500 }, pairing),
    ).toBeNull();
  });
});

describe("hourlyRateMovement", () => {
  /**
   * PO-0313's final period: base ÷ regular hours reads (2,275.20 + 1,516.80) ÷
   * 72 = 52.67 an hour against a real 31.60, a 66.7% "rise". Regular Earnings ÷
   * Regular Hours answers 31.60 both sides.
   */
  it("is unmoved by a period that is half PTO", () => {
    const movement = hourlyRateMovement(
      {
        "Regular Hours": 72,
        "Regular Earnings": 2275.2,
        "PTO Pay": 1516.8,
      },
      {
        "Regular Hours": 80,
        "Regular Earnings": 2528,
        "PTO Pay": 0,
      },
      classifyComponent,
    );

    expect(movement?.currentRate).toBeCloseTo(31.6, 4);
    expect(movement?.previousRate).toBeCloseTo(31.6, 4);
    expect(movement?.changePct).toBeCloseTo(0, 6);
    expect(movement?.similarHours).toBe(false);
  });

  it("reports a real rate move, and says the hours are similar", () => {
    const movement = hourlyRateMovement(
      { "Regular Hours": 80, "Regular Earnings": 2528 },
      { "Regular Hours": 80, "Regular Earnings": 2080 },
      classifyComponent,
    );

    expect(movement?.previousRate).toBeCloseTo(26, 4);
    expect(movement?.currentRate).toBeCloseTo(31.6, 4);
    expect(movement?.changePct).toBeCloseTo(21.538, 3);
    expect(movement?.similarHours).toBe(true);
  });

  it("answers null when either side has no rate", () => {
    expect(
      hourlyRateMovement(
        { "Regular Hours": 0, "Regular Earnings": 0 },
        { "Regular Hours": 80, "Regular Earnings": 2080 },
        classifyComponent,
      ),
    ).toBeNull();
  });

  /** One pairing for both sides, taken from the current period and then the previous. */
  it("uses the previous period's columns when the current has none", () => {
    const movement = hourlyRateMovement(
      { "Gross Pay": 0 },
      { "Regular Hours": 80, "Regular Earnings": 2080 },
      classifyComponent,
    );
    expect(movement).toBeNull();

    const other = hourlyRateMovement(
      { "Regular Hours": 80, "Regular Earnings": 2080 },
      { "Regular Hours": 80, "Regular Earnings": 2080 },
      classifyComponent,
    );
    expect(other?.changePct).toBe(0);
  });
});
