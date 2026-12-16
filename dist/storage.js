import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Vercel functions can only write to /tmp. Local development keeps the
// existing uploads folder. Use a shared root so static serving and multer
// agree on the same path in both environments.
export const uploadsDir = process.env.VERCEL
    ? path.join(os.tmpdir(), 'sos-katol-uploads')
    : path.resolve(process.cwd(), 'uploads');
export const docsDir = path.join(uploadsDir, 'docs');
export const photosDir = path.join(uploadsDir, 'photos');
export const studentsDir = path.join(uploadsDir, 'students');
for (const directory of [uploadsDir, docsDir, photosDir, studentsDir]) {
    fs.mkdirSync(directory, { recursive: true });
}
