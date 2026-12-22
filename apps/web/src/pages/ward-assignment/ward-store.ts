import type { DoctorPrimaryKey, WardDirectorySnapshot } from "@rakazo/contracts";
import { defaultDoctorPrimaryKey } from "@rakazo/contracts";
import { createWardDemo } from "./demo-data";
import type { WardDemo } from "./model";
import { removeWardField } from "./model";
import { isPlannedLeave, plannedLeaveAttribute } from "./review/review-types";
import { refreshSavedWardStyles } from "./ward-xlsx";

const storeName = "workbooks";
const reviewDirectoryStore = "review-directory";

export interface WardSnapshot {
  revision: number;
  workbook: WardDemo;
}

let connection: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("rakazo-ward-assignment-demo", 2);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName))
        request.result.createObjectStore(storeName);
      request.result.createObjectStore(reviewDirectoryStore);
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => {
        database.close();
        connection = undefined;
      };
      resolve(database);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Reload other Ward Assignment tabs to open the contact list."));
    };
  }).catch((error: unknown) => {
    connection = undefined;
    throw error;
  });
  return connection;
}

export interface WardReviewDirectory extends WardDirectorySnapshot {
  primaryKey: DoctorPrimaryKey;
}

export function emptyWardReviewDirectory(): WardReviewDirectory {
  return {
    revision: 0,
    primaryKey: defaultDoctorPrimaryKey,
    doctors: [],
    attributes: [plannedLeaveAttribute],
    attributeValues: [],
  };
}

export async function loadLegacyWardReviewDirectory(
  scope: string,
): Promise<WardReviewDirectory | null> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction([reviewDirectoryStore, storeName]);
    const saved = transaction.objectStore(reviewDirectoryStore).get(scope);
    const legacy = transaction.objectStore(storeName).get(scope);
    transaction.oncomplete = () => {
      const directory = saved.result as WardReviewDirectory | undefined;
      if (
        directory &&
        (directory.revision > 0 ||
          directory.doctors?.length ||
          directory.attributes ||
          directory.attributeValues)
      ) {
        resolve({
          revision: directory.revision,
          primaryKey: directory.primaryKey ?? defaultDoctorPrimaryKey,
          doctors: (directory.doctors ?? []).map(({ corpId, name }) => ({ corpId, name })),
          attributeValues: (directory.attributeValues ?? []).map(
            ({ corpId, attributeId, month, value }) => ({ corpId, attributeId, month, value }),
          ),
          attributes: (directory.attributes ?? [plannedLeaveAttribute]).map((attribute) => ({
            id: attribute.id,
            label: attribute.label,
            type: attribute.type ?? "text",
            period: attribute.period ?? (isPlannedLeave(attribute) ? "monthly" : "per-doctor"),
            choices: attribute.choices,
            onWorksheet: attribute.onWorksheet ?? true,
            checkOnUpload: attribute.checkOnUpload ?? true,
          })),
        });
        return;
      }
      const previous = legacy.result as WardSnapshot | undefined;
      const doctors = Object.values(previous?.workbook?.doctors ?? {}).map(({ corpId, name }) => ({
        corpId,
        name,
      }));
      resolve(doctors.length ? { ...emptyWardReviewDirectory(), doctors } : null);
    };
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Could not read the contact list."));
  });
}

export async function loadWardSnapshot(scope: string): Promise<WardSnapshot> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = database.transaction(storeName).objectStore(storeName).get(scope);
    request.onsuccess = () => {
      const saved = request.result as WardSnapshot | undefined;
      if (saved === undefined)
        resolve({
          revision: 0,
          workbook: import.meta.env.DEV
            ? createWardDemo()
            : { version: 1, doctors: {}, fields: [], months: {} },
        });
      else if (saved.workbook?.version === 1 && Number.isSafeInteger(saved.revision)) {
        try {
          const workbook = refreshSavedWardStyles(removeWardField(saved.workbook, "location"));
          resolve({ ...saved, workbook });
        } catch (error) {
          reject(error);
        }
      } else reject(new Error("This demo workbook could not be read."));
    };
    request.onerror = () => reject(request.error);
  });
}

export async function saveWardSnapshot(
  scope: string,
  expectedRevision: number,
  next: WardSnapshot,
): Promise<void> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, "readwrite");
    const store = transaction.objectStore(storeName);
    const read = store.get(scope);
    let changedElsewhere = false;
    read.onsuccess = () => {
      const saved = read.result as WardSnapshot | undefined;
      if ((saved?.revision ?? 0) === expectedRevision) store.put(next, scope);
      else {
        changedElsewhere = true;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => {
      reject(
        changedElsewhere
          ? new Error("This workbook changed in another tab. Reload to get the latest version.")
          : (transaction.error ?? new Error("Your change could not be saved.")),
      );
    };
  });
}
