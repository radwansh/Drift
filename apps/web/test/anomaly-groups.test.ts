import { describe, it, expect } from "vitest";
import {
  groupAnomalies,
  openExposureTotal,
  withReviews,
  type ReviewedAnomaly,
} from "@/components/dashboard/anomaly-groups";
import type { AnomalyResult } from "@saas/payroll-core";

/**
 * **Review PR 12.3: the panel groups, counts and totals what is still open.**
 *
 * The panel was a flat list, so the US year presented 345
 * `net_change_beyond_tolerance` warnings as 345 separate things to read — they
 * are one thing, a commission cycle. And the 9.3 exposure tile summed every
 * finding, so marking one reviewed changed nothing on it.
 */

const flag = (
  employeeId: string,
  type: string,
  severity: AnomalyResult["severity"],
  amount: number | null,
  counted = true,
): AnomalyResult => ({
  employeeId,
  employeeName: employeeId,
  type,
  severity,
  description: `${type} on ${employeeId}`,
  exposure: amount === null ? null : { amount, basis: "the movement in net", counted },
});

describe("grouping the panel", () => {
  it("presents 345 commission warnings as one group", () => {
    const many = Array.from({ length: 345 }, (_, i) =>
      flag(`US-${i}`, "net_change_beyond_tolerance", "warning", 100),
    );
    const groups = groupAnomalies(withReviews(many, []));

    expect(groups).toHaveLength(1);
    expect(groups[0]!.count).toBe(345);
    expect(groups[0]!.openCount).toBe(345);
    expect(groups[0]!.exposure).toBeCloseTo(34_500, 2);
    // A warning group of 345 expanded on arrival is the flat list again.
    expect(groups[0]!.defaultOpen).toBe(false);
  });

  it("opens criticals and orders them first", () => {
    const groups = groupAnomalies(
      withReviews(
        [
          flag("A", "net_change_beyond_tolerance", "warning", 100),
          flag("B", "paid_after_termination", "critical", 5_000),
        ],
        [],
      ),
    );

    expect(groups[0]!.type).toBe("paid_after_termination");
    expect(groups[0]!.defaultOpen).toBe(true);
    expect(groups[1]!.defaultOpen).toBe(false);
  });

  it("keeps a measurement out of the group total", () => {
    // `base_rate_change` carries the size of a step, not money anybody owes —
    // review PR 9.3 marks it `counted: false` so no total absorbs it. Summing
    // it here would reintroduce that bug one level up.
    const groups = groupAnomalies(
      withReviews([flag("A", "base_rate_change", "warning", 4_000, false)], []),
    );

    expect(groups[0]!.count).toBe(1);
    expect(groups[0]!.exposure).toBe(0);
    expect(groups[0]!.hasCountedExposure).toBe(false);
  });
});

describe("the review status", () => {
  it("reads open where nothing has been recorded", () => {
    const [only] = withReviews([flag("PO-0218", "net_change_beyond_tolerance", "warning", 2_358.98)], []);
    expect(only!.review).toBe("open");
    expect(only!.note).toBeNull();
  });

  it("attaches a recorded judgement and its note", () => {
    const [only] = withReviews(
      [flag("QH-1004", "net_change_beyond_tolerance", "warning", 1_000)],
      [
        {
          employeeExternalId: "QH-1004",
          flagType: "net_change_beyond_tolerance",
          status: "reviewed",
          note: "Checked — this is the commission cycle.",
        },
      ],
    );
    expect(only!.review).toBe("reviewed");
    expect(only!.note).toBe("Checked — this is the commission cycle.");
  });

  it("does not cross flag types on one employee", () => {
    const reviewed = withReviews(
      [
        flag("QH-1004", "net_change_beyond_tolerance", "warning", 1_000),
        flag("QH-1004", "base_rate_change", "warning", 500, false),
      ],
      [
        {
          employeeExternalId: "QH-1004",
          flagType: "net_change_beyond_tolerance",
          status: "reviewed",
          note: null,
        },
      ],
    );
    expect(reviewed[0]!.review).toBe("reviewed");
    expect(reviewed[1]!.review).toBe("open");
  });
});

describe("the exposure tile", () => {
  const anomalies: ReviewedAnomaly[] = withReviews(
    [
      flag("PO-0218", "net_change_beyond_tolerance", "warning", 2_358.98),
      flag("PO-0219", "net_change_beyond_tolerance", "warning", 1_000),
      flag("PO-0220", "base_rate_change", "warning", 9_999, false),
    ],
    [
      {
        employeeExternalId: "PO-0219",
        flagType: "net_change_beyond_tolerance",
        status: "reviewed",
        note: null,
      },
    ],
  );

  it("counts only what nobody has dealt with", () => {
    // PO-0219 is reviewed; the base-rate measurement is never counted.
    expect(openExposureTotal(anomalies)).toBeCloseTo(2_358.98, 2);
  });

  it("falls as flags are marked reviewed", () => {
    const after = withReviews(
      anomalies,
      anomalies.map((a) => ({
        employeeExternalId: a.employeeId,
        flagType: a.type,
        status: "reviewed",
        note: null,
      })),
    );
    expect(openExposureTotal(after)).toBe(0);
  });

  it("treats accepted as dealt with too", () => {
    // A real problem somebody is already correcting is not open exposure.
    const accepted = withReviews(
      [flag("PO-0218", "paid_after_termination", "critical", 2_358.98)],
      [
        {
          employeeExternalId: "PO-0218",
          flagType: "paid_after_termination",
          status: "accepted",
          note: "Payroll is recovering it.",
        },
      ],
    );
    expect(openExposureTotal(accepted)).toBe(0);
  });
});

describe("the filters", () => {
  const all = withReviews(
    [
      flag("A", "net_change_beyond_tolerance", "warning", 100),
      flag("B", "paid_after_termination", "critical", 5_000),
      flag("C", "net_change_beyond_tolerance", "info", 50),
    ],
    [
      {
        employeeExternalId: "A",
        flagType: "net_change_beyond_tolerance",
        status: "reviewed",
        note: null,
      },
    ],
  );

  it("filters by severity", () => {
    const groups = groupAnomalies(all, { severity: ["critical"] });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.type).toBe("paid_after_termination");
  });

  it("filters by type", () => {
    const groups = groupAnomalies(all, { type: ["net_change_beyond_tolerance"] });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.count).toBe(2);
  });

  it("filters to the unreviewed", () => {
    const groups = groupAnomalies(all, { unreviewedOnly: true });
    const net = groups.find((g) => g.type === "net_change_beyond_tolerance");
    // A is reviewed, C is not.
    expect(net?.count).toBe(1);
    expect(net?.items[0]!.employeeId).toBe("C");
  });

  it("filters by department through the caller's lookup", () => {
    const departments: Record<string, string> = { A: "Sales", B: "Warehouse", C: "Sales" };
    const groups = groupAnomalies(all, { department: ["Warehouse"] }, (id) => departments[id] ?? null);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.items[0]!.employeeId).toBe("B");
  });

  it("makes a group's count agree with the rows under it", () => {
    // Filtering is applied to the items and the groups built from what is left,
    // so a count can never disagree with what the reader can see.
    const groups = groupAnomalies(all, { unreviewedOnly: true });
    for (const group of groups) {
      expect(group.count).toBe(group.items.length);
    }
  });
});
