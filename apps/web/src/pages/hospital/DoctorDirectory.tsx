import type {
  DirectoryView,
  HospitalAccess,
  HospitalDoctor,
  MonthlyDoctor,
} from "@rakazo/contracts";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQueryUserId } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { hospitalApi } from "./api";

const blank: HospitalDoctor = {
  id: "",
  name: "",
  corpId: "",
  email: "",
  position: "",
  specialty: "",
  aliases: [],
  senior: false,
  active: true,
  employee: true,
  verified: false,
};
const initial: MonthlyDoctor = { participation: "In", team: "", eligibleCall: "", priority: "" };
const roles: { label: string; value: HospitalAccess }[] = [
  { value: "none", label: "No access" },
  { value: "maintainer", label: "Doctor verification" },
  { value: "approver", label: "Leave approval" },
  { value: "manager", label: "Doctor verification and leave approval" },
  { value: "roster", label: "Roster manager" },
  { value: "secretary", label: "Secretary" },
];
function Profile({
  doctor,
  save,
  disabled,
}: {
  doctor: HospitalDoctor;
  disabled: boolean;
  save: (d: HospitalDoctor) => void;
}) {
  const [aliases, setAliases] = useState(doctor.aliases.join(", "));
  const [draft, setDraft] = useState(doctor);
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        save({
          ...draft,
          aliases: aliases
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean),
        });
      }}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        {(
          [
            ["name", "Full name"],
            ["corpId", "Corp ID"],
            ["email", "HA email"],
            ["position", "Position"],
            ["specialty", "Specialty"],
          ] as const
        ).map(([key, label]) => (
          <Field key={key}>
            <FieldLabel htmlFor={`profile-${key}`}>{label}</FieldLabel>
            <Input
              id={`profile-${key}`}
              value={draft[key]}
              type={key === "email" ? "email" : "text"}
              readOnly={key === "corpId" && doctor.verified}
              required={key === "name" || key === "corpId"}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
            />
          </Field>
        ))}
        <Field>
          <FieldLabel htmlFor="aliases">Aliases (comma separated)</FieldLabel>
          <Input value={aliases} id="aliases" onChange={(e) => setAliases(e.target.value)} />
        </Field>
      </FieldGroup>
      <div className="flex flex-wrap gap-5">
        {(
          [
            ["employee", "Hospital employee"],
            ["senior", "Senior"],
            ["active", "Active"],
            ["verified", "Identity verified"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft[key]}
              disabled={key === "verified" && doctor.verified}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })}
            />
            {label}
          </label>
        ))}
      </div>
      <Button disabled={disabled} type="submit">
        Save profile
      </Button>
    </form>
  );
}
function Schedule({
  current,
  save,
  disabled,
}: {
  current: MonthlyDoctor;
  save: (d: MonthlyDoctor) => void;
  disabled: boolean;
}) {
  const [fields, setFields] = useState(current);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save(fields);
      }}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        {(
          [
            ["team", "Team"],
            ["priority", "Priority"],
            ["eligibleCall", "Eligible call"],
          ] as const
        ).map(([key, label]) => (
          <Field key={key}>
            <FieldLabel htmlFor={key}>{label}</FieldLabel>
            <Input
              id={key}
              value={fields[key]}
              onChange={(e) => setFields({ ...fields, [key]: e.target.value })}
            />
          </Field>
        ))}
        <Field>
          <FieldLabel htmlFor="participation">Participation</FieldLabel>
          <OptionSelect
            id="participation"
            value={fields.participation}
            onValueChange={(participation) => setFields({ ...fields, participation })}
            options={[
              { value: "In", label: "In" },
              { value: "Out1", label: "Out1 (whole month)" },
              { value: "Out2", label: "Out2 (weekends)" },
            ]}
          />
        </Field>
      </FieldGroup>
      <Button disabled={disabled} type="submit">
        Save month
      </Button>
    </form>
  );
}
function Duplicate({
  left,
  right,
  resolve,
  disabled,
}: {
  left: HospitalDoctor;
  right: HospitalDoctor;
  resolve: (keep: string, other: string, merge: boolean) => void;
  disabled: boolean;
}) {
  const [keep, setKeep] = useState("");
  const differentEmails = !!left.email && !!right.email && left.email !== right.email;
  return (
    <div className="my-3 space-y-2 rounded-lg border p-4">
      {[left, right].map((d) => (
        <div key={d.id} className="flex flex-wrap items-center gap-3 text-sm">
          <strong>{d.name}</strong>
          {d.corpId} {d.email} {d.verified ? "Verified" : "Pending"}
          <Button
            size="sm"
            variant="outline"
            disabled={
              disabled ||
              differentEmails ||
              (left.verified && right.verified && left.corpId !== right.corpId) ||
              (!d.verified && (left.verified || right.verified))
            }
            onClick={() => setKeep(d.id)}
          >
            Keep this profile
          </Button>
        </div>
      ))}
      {differentEmails && !(left.verified && right.verified) && (
        <p className="text-sm text-muted-foreground">
          To merge, verify which email to keep and clear the obsolete email in the other profile
          first.
        </p>
      )}
      {keep ? (
        <div className="space-y-2">
          <p className="text-sm">
            Move all leave records to {(keep === left.id ? left : right).name} (
            {(keep === left.id ? left : right).corpId}) and retire the other profile? The combined
            history will be available to{" "}
            {(keep === left.id ? left : right).email ||
              (keep === left.id ? right : left).email ||
              "managers only"}
            .
          </p>
          <Button
            disabled={disabled}
            onClick={() => resolve(keep, keep === left.id ? right.id : left.id, true)}
          >
            Confirm merge
          </Button>{" "}
          <Button variant="ghost" onClick={() => setKeep("")}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => resolve(left.id, right.id, false)}
        >
          Different people
        </Button>
      )}
    </div>
  );
}
export function DoctorDirectory() {
  const [month, setMonth] = useState(() =>
    new Date(Date.now() + 28800000).toISOString().slice(0, 7),
  );
  const [query, setQuery] = useState("");
  const [chosen, choose] = useState<string | null>(null);
  const userId = useQueryUserId();
  const read = useQuery({
    queryKey: ["hospital-directory", userId, selectedSpaceId(), month],
    gcTime: 0,
    queryFn: () => hospitalApi("directory", { month }),
    retry: false,
    enabled: !!month,
    refetchOnWindowFocus: true,
  });
  const write = useManagedOperation();
  const view: DirectoryView | undefined = read.isError ? undefined : read.data;
  const doctor = chosen === "" ? blank : view?.doctors.find((d) => d.id === chosen);
  const save = (operation: () => Promise<unknown>) =>
    write.run(async (scope) => {
      await operation();
      if (scope.isCurrent()) {
        choose(null);
        await read.refetch();
      }
    });
  const revision = view?.revision ?? 0;
  return (
    <main className="h-full overflow-auto bg-background text-foreground">
      <div className="mx-auto max-w-6xl space-y-6 p-5 sm:p-9">
        <div className="flex flex-wrap items-center gap-3">
          <Link aria-label="Back" to="/app">
            <ArrowLeft size={18} />
          </Link>
          <h1 className="mr-auto text-xl font-semibold">Doctor directory</h1>
          <Input
            type="month"
            aria-label="Roster month"
            className="w-auto"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              choose(null);
            }}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Refresh"
            onClick={() => void read.refetch()}
          >
            <RefreshCw />
          </Button>
          {view?.canEdit && (
            <Button onClick={() => choose("")}>
              <Plus />
              Add doctor
            </Button>
          )}
        </div>
        {read.isLoading && <p>Loading directory…</p>}
        {(read.error || write.error) && (
          <p role="alert" className="text-destructive">
            {(read.error ?? write.error)?.message}
          </p>
        )}
        {view && (
          <>
            {view.members.length > 0 && (
              <details>
                <summary className="cursor-pointer text-sm font-medium">Manage access</summary>
                {view.members.map((m) => (
                  <div key={m.userId} className="mt-3 flex items-center gap-3">
                    <span className="w-52">{m.name}</span>
                    <OptionSelect
                      aria-label={`Access for ${m.name}`}
                      disabled={write.pending}
                      value={m.role}
                      options={roles}
                      onValueChange={(role) =>
                        save(() => hospitalApi("access", { revision, role, userId: m.userId }))
                      }
                    />
                  </div>
                ))}
              </details>
            )}
            {view.duplicates.length > 0 && (
              <details>
                <summary className="cursor-pointer font-medium">
                  Possible duplicates ({view.duplicates.length})
                </summary>
                {view.duplicates.map(([a, b]) => (
                  <Duplicate
                    key={a + b + revision}
                    left={view.doctors.find((d) => d.id === a)!}
                    right={view.doctors.find((d) => d.id === b)!}
                    disabled={write.pending}
                    resolve={(keep, other, merge) =>
                      save(() => hospitalApi("resolve", { keep, other, merge, revision }))
                    }
                  />
                ))}
              </details>
            )}
            {doctor && (
              <section
                className="space-y-5 rounded-lg border p-5"
                key={doctor.id + month + revision}
              >
                <div className="flex items-center justify-between">
                  <SectionHeading as="h2" variant="heading">
                    {doctor.name || "New doctor"}
                  </SectionHeading>
                  <Button variant="ghost" onClick={() => choose(null)}>
                    Close
                  </Button>
                </div>
                {view.canEdit && (
                  <Profile
                    doctor={doctor}
                    disabled={write.pending}
                    save={(data) =>
                      save(() => hospitalApi("saveDoctor", { doctor: data, revision }))
                    }
                  />
                )}
                {view.canSchedule && doctor.verified && doctor.active && (
                  <>
                    <h3 className="border-t pt-4 font-medium">Roster for {month}</h3>
                    <Schedule
                      current={view.monthly[doctor.id] ?? initial}
                      disabled={write.pending}
                      save={(fields) =>
                        save(() =>
                          hospitalApi("saveMonth", {
                            revision,
                            month,
                            doctorId: doctor.id,
                            fields,
                          }),
                        )
                      }
                    />
                  </>
                )}
              </section>
            )}
            <Input
              type="search"
              aria-label="Find a doctor"
              placeholder="Search name, alias or Corp ID"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="overflow-x-auto">
              <table className="w-full whitespace-nowrap text-left text-sm">
                <thead>
                  <tr className="border-b text-muted-foreground">
                    {[
                      "Doctor",
                      "Corp ID",
                      "Status",
                      "Position",
                      "Team",
                      "Priority",
                      "Eligible call",
                      "Participation",
                      "Planned leave",
                    ].map((h) => (
                      <th key={h} className="p-3 font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {view.doctors
                    .filter((d) =>
                      [d.name, d.corpId, ...d.aliases].some((n) =>
                        n.toLowerCase().includes(query.toLowerCase()),
                      ),
                    )
                    .sort(
                      (a, b) =>
                        Number(a.verified) - Number(b.verified) || a.name.localeCompare(b.name),
                    )
                    .map((d) => {
                      const m = view.monthly[d.id] ?? initial;
                      return (
                        <tr key={d.id} className="border-b hover:bg-muted">
                          <td className="p-3">
                            <button
                              type="button"
                              className="font-medium underline-offset-4 hover:underline"
                              onClick={() => {
                                choose(d.id);
                                document.querySelector("main")?.scrollTo(0, 0);
                              }}
                            >
                              {d.name}
                            </button>
                          </td>
                          {[
                            d.corpId,
                            !d.active ? "Inactive" : d.verified ? "Verified" : "Pending",
                            d.position,
                            m.team,
                            m.priority,
                            m.eligibleCall,
                            d.verified && d.active ? m.participation : "",
                            view.plannedLeave?.[d.id]
                              ?.map(
                                ({ date, part }) =>
                                  date.slice(-2) + (part === "FULL" ? "" : " " + part),
                              )
                              .join(", "),
                          ].map((v, i) => (
                            <td key={String(i) + v} className="p-3">
                              {v || "—"}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
            {!view.doctors.length && (
              <p className="text-sm text-muted-foreground">No registered doctors in this space.</p>
            )}
          </>
        )}
      </div>
    </main>
  );
}
