import type { AssignmentRow, Doctor, DoctorSlot, WardDemo, WardField, WardSheet } from "./model";
import { withDoctorRanks, withSharedPlannedLeave } from "./model";

export const DEMO_MONTH = "2026-11";

function demoCorpId(id: number): string {
  return `DEMO-${id}`;
}

function createDoctors(): Record<string, Doctor> {
  const names: Array<[number, string, string?]> = [
    [101, "Avery North", "A. North"],
    [102, "Morgan Vale", "M. Vale"],
    [103, "Riley Brooks"],
    [104, "Jamie Reed"],
    [105, "Casey Stone"],
    [106, "Taylor Finch"],
    [107, "Quinn Harper"],
    [108, "Robin Shore"],
    [109, "Rowan Ellis"],
    [110, "Drew Lake"],
    [111, "Cameron Bell"],
    [112, "Jules Archer"],
    [113, "Kendall White"],
    [114, "Jordan West"],
    [115, "Blair Forest"],
    [116, "Sam Palmer"],
    [117, "Logan Spring"],
    [118, "Marley Field"],
    [119, "Dakota Flynn"],
    [120, "Remy Fox"],
    [121, "Alex Linden"],
    [122, "Dylan Gray"],
    [123, "Ellis Rivers"],
    [124, "Harley Wells"],
    [125, "Reese Murray"],
    [126, "Sydney Clay"],
    [127, "Sasha Frost"],
    [128, "Devon Pike"],
    [129, "Nico Arbor"],
  ];
  return Object.fromEntries(
    names.map(([id, name, alias]) => {
      const corpId = demoCorpId(id);
      return [corpId, { corpId, name, aliases: alias ? [alias] : [] }];
    }),
  );
}

function createFields(): WardField[] {
  return [
    {
      id: "ward",
      label: "Ward",
      kind: "group",
      options: ["2A", "3B", "4C", "6C", "CCU", "EMW", "SOPD", "Relieving"],
    },
    {
      id: "specialty",
      label: "Sub-specialty",
      kind: "group",
      options: [
        "General Medicine",
        "Geriatrics",
        "Respiratory",
        "Cardiology",
        "Renal",
        "Endocrine",
      ],
    },
    { id: "team", label: "Team", kind: "group", options: ["Team A", "Team B", "Team C", "Team D"] },
    { id: "priority", label: "Priority", kind: "number", options: [] },
  ];
}

function row(
  id: string,
  ward: string,
  specialty: string,
  team: string,
  doctors: [number | null, number | null, number | null],
  cells: Record<string, string> = {},
): AssignmentRow {
  const [intern, resident, senior] = doctors;
  const slots: Partial<Record<DoctorSlot, string>> = {};
  if (intern !== null) slots.intern = demoCorpId(intern);
  if (resident !== null) slots.resident = demoCorpId(resident);
  if (senior !== null) slots.senior = demoCorpId(senior);
  return {
    id,
    corpId: null,
    slots,
    cells: { ward, specialty, team, ...cells },
  };
}

function createNovemberSheets(): WardSheet[] {
  return [
    {
      id: "junior",
      name: "Junior AC_Resident",
      rows: [
        {
          ...row("j-01", "2A", "General Medicine", "Team A", [101, 102, 103], {
            priority: "1",
            "leave-resident": "18 PM, 23–24",
          }),
          appearance: { resident: { suffix: "(ICU) #" } },
        },
        {
          ...row("j-02", "2A", "General Medicine", "Team A", [104, 105, 106], {
            "leave-intern": "12 AM",
          }),
          appearance: { resident: { suffix: "(HHH)" }, senior: { suffix: "*" } },
        },
        row("j-03", "3B", "Geriatrics", "Team B", [107, 108, 109], {
          priority: "2",
          "leave-senior": "9–11",
        }),
        row("j-04", "3B", "Geriatrics", "Team B", [110, 111, 112], {}),
        row("j-05", "4C", "Respiratory", "Team C", [116, 113, 114], {
          priority: "1",
          "leave-resident": "26 PM",
        }),
        row("j-06", "CCU", "Cardiology", "Team C", [null, 115, 118], {
          "leave-senior": "16–17",
        }),
        row("j-07", "6C", "Renal", "Team D", [119, 120, 121], {
          "leave-resident": "3–4",
        }),
        row("j-08", "SOPD", "Endocrine", "Team D", [null, 122, 123], {}),
        row("j-09", "EMW", "General Medicine", "Team A", [null, 124, null], {}),
        row("j-10", "Relieving", "General Medicine", "Team B", [null, 125, null], {}),
        row("j-11", "6C", "Renal", "Team C", [null, 128, null], {}),
      ],
    },
    {
      id: "senior",
      name: "Senior",
      rows: [
        row("s-01", "2A", "General Medicine", "Team A", [null, null, 103], {
          priority: "1",
        }),
        row("s-02", "2A", "General Medicine", "Team A", [null, null, 106], {}),
        row("s-03", "3B", "Geriatrics", "Team B", [null, null, 109], {
          "leave-senior": "9–11",
        }),
        row("s-04", "4C", "Respiratory", "Team C", [null, null, 114], {}),
        row("s-05", "CCU", "Cardiology", "Team C", [null, null, 118], {
          "leave-senior": "16–17",
        }),
        row("s-06", "6C", "Renal", "Team D", [null, null, 121], {}),
      ],
    },
    {
      id: "intern",
      name: "Intern",
      rows: [
        row("i-01", "2A", "General Medicine", "Team A", [101, null, null], {}),
        row("i-02", "2A", "General Medicine", "Team A", [104, null, null], {
          "leave-intern": "12 AM",
        }),
        row("i-03", "3B", "Geriatrics", "Team B", [107, null, null], {}),
        row("i-04", "3B", "Geriatrics", "Team B", [110, null, null], {}),
        row("i-05", "4C", "Respiratory", "Team C", [116, null, null], {}),
        row("i-06", "6C", "Renal", "Team D", [119, null, null], {}),
      ],
    },
  ];
}

export function createWardDemo(): WardDemo {
  const doctors = createDoctors();
  return {
    version: 1,
    doctors,
    fields: createFields(),
    months: {
      [DEMO_MONTH]: withDoctorRanks(
        withSharedPlannedLeave({
          sheets: createNovemberSheets(),
          groupLeads: { team: { "Team A": demoCorpId(106), "Team C": demoCorpId(114) } },
          special: [
            {
              id: "special-01",
              corpId: demoCorpId(126),
              cells: {
                priority: "2",
                notes: "Call only, confirmed by the roster manager.",
              },
            },
            {
              id: "special-02",
              corpId: demoCorpId(127),
              cells: {
                notes: "Added after a verbal request for weekend coverage.",
              },
            },
          ],
        }),
      ),
    },
  };
}
