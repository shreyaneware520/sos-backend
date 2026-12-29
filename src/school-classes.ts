import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { db } from './db/database.js';

export const SCHOOL_CLASSES = [
  'Nursery', 'Junior KG', 'Senior KG',
  'Class 1', 'Class 2', 'Class 3', 'Class 4', 'Class 5',
  'Class 6', 'Class 7', 'Class 8', 'Class 9', 'Class 10'
] as const;

const LEGACY_NAMES: Partial<Record<typeof SCHOOL_CLASSES[number], string>> = {
  'Class 1': 'Class I',
  'Class 2': 'Class II',
  'Class 3': 'Class III',
  'Class 4': 'Class IV',
  'Class 5': 'Class V',
  'Class 6': 'Class VI',
  'Class 7': 'Class VII',
  'Class 8': 'Class VIII',
  'Class 9': 'Class IX',
  'Class 10': 'Class X'
};

export function canonicalSchoolClassName(name: string): string | null {
  if ((SCHOOL_CLASSES as readonly string[]).includes(name)) return name;
  const entry = Object.entries(LEGACY_NAMES).find(([, legacy]) => legacy === name);
  return entry?.[0] || null;
}

export function schoolClassStorageNames(name: string): string[] {
  const canonical = canonicalSchoolClassName(name);
  if (!canonical) return [name];
  const legacy = LEGACY_NAMES[canonical as typeof SCHOOL_CLASSES[number]];
  return name === canonical ? [canonical, ...(legacy ? [legacy] : [])] : [name, canonical];
}

const classDetails = (name: string) => {
  const grade = SCHOOL_CLASSES.indexOf(name as typeof SCHOOL_CLASSES[number]);
  const gradeNumber = grade < 3 ? String(grade - 2) : String(grade - 2);
  const wing = grade < 3 ? 'Early Years' : grade < 8 ? 'Primary' : grade < 11 ? 'Middle' : 'Secondary';
  return { gradeNumber, wing };
};

export async function listSchoolClasses() {
  return Promise.all(SCHOOL_CLASSES.map(async (name) => {
    const stored = await findSchoolClass(name);
    const { gradeNumber, wing } = classDetails(name);
    const sections = stored
      ? (await db.prepare('SELECT name FROM sections WHERE class_id = ? ORDER BY name').all(stored.id)).map((row: any) => row.name)
      : [];
    return {
      id: stored?.id ?? null,
      name,
      storageNames: schoolClassStorageNames(name),
      grade_number: stored?.grade_number ?? gradeNumber,
      wing: stored?.wing ?? wing,
      sections
    };
  }));
}

export async function findSchoolClass(name: string, client?: PoolClient) {
  for (const candidate of schoolClassStorageNames(name)) {
    const stored = await db.prepare('SELECT * FROM classes WHERE name = ?', client).get(candidate);
    if (stored) return stored;
  }
  return undefined;
}

export async function ensureSchoolClass(name: string, client?: PoolClient) {
  const canonical = canonicalSchoolClassName(name);
  if (!canonical) throw new Error('Unsupported school class.');
  let stored = await findSchoolClass(canonical, client) as any;
  if (stored) return stored;
  const { gradeNumber, wing } = classDetails(canonical);
  const id = `cls-${randomUUID()}`;
  await db.prepare(`
    INSERT INTO classes (id, name, grade_number, wing, room_number, class_teacher_name)
    VALUES (?, ?, ?, ?, NULL, NULL) ON CONFLICT(name) DO NOTHING
  `, client).run(id, canonical, gradeNumber, wing);
  stored = await findSchoolClass(canonical, client);
  return stored;
}

export async function renameEmptySchoolSection(className: string, sectionName: string, newName: string, client: PoolClient) {
  const schoolClass = await findSchoolClass(className, client);
  if (!schoolClass) return { ok: false, status: 404, error: 'Class not found.' } as const;
  await db.prepare('SELECT id FROM classes WHERE id = ? FOR UPDATE', client).get(schoolClass.id);
  const section = await db.prepare('SELECT id FROM sections WHERE class_id = ? AND lower(name) = lower(?)', client)
    .get(schoolClass.id, sectionName);
  if (!section) return { ok: false, status: 404, error: `${className} Section ${sectionName} was not found.` } as const;
  const duplicate = await db.prepare('SELECT id FROM sections WHERE class_id = ? AND lower(name) = lower(?) AND id != ?', client)
    .get(schoolClass.id, newName, section.id);
  if (duplicate) return { ok: false, status: 409, error: `${className} already has a section named ${newName}.` } as const;

  const names = schoolClassStorageNames(className);
  const filter = `class_name IN (${names.map(() => '?').join(', ')}) AND lower(section) = lower(?)`;
  const destinationAllocation = await db.prepare(`
    SELECT id FROM teacher_allocations
    WHERE class_name IN (${names.map(() => '?').join(', ')}) AND lower(section) = lower(?)
  `, client).get(...names, newName);
  if (destinationAllocation) return { ok: false, status: 409, error: `${className} Section ${newName} already has teaching assignments.` } as const;
  for (const table of ['students', 'timetables', 'attendance', 'student_attendance', 'assignments', 'results', 'uploaded_photos']) {
    const references = await db.prepare(`SELECT COUNT(*)::int AS count FROM ${table} WHERE ${filter}`, client)
      .get(...names, sectionName) as { count: number };
    if (references.count) {
      return { ok: false, status: 409, error: 'This section is already used by school records and cannot be renamed.' } as const;
    }
  }

  await db.prepare(`UPDATE teacher_allocations SET section = ? WHERE ${filter}`, client).run(newName, ...names, sectionName);
  await db.prepare('UPDATE sections SET name = ? WHERE id = ?', client).run(newName, section.id);
  return { ok: true, section: { id: section.id, className, name: newName } } as const;
}
