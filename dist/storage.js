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
// Uploaded photos and documents live in a private Supabase bucket, because files
// written on Vercel are lost when the function instance ends.
function fileStorage() {
    const origin = process.env.SUPABASE_URL?.replace(/\/$/, '');
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!origin || !key)
        return undefined;
    return {
        base: `${origin}/storage/v1`,
        bucket: process.env.SUPABASE_STORAGE_BUCKET || 'sos-katol-uploads',
        headers: { apikey: key, Authorization: `Bearer ${key}` }
    };
}
/** Uploads a file and returns its object path, which is what the database stores. */
export async function saveFile(objectPath, body, contentType) {
    const storage = fileStorage();
    if (!storage)
        throw Object.assign(new Error('Supabase Storage is not configured on the backend.'), { status: 503 });
    const { base, bucket, headers } = storage;
    const upload = () => fetch(`${base}/object/${encodeURIComponent(bucket)}/${objectPath.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': contentType, 'x-upsert': 'false' }, body: new Blob([new Uint8Array(body)])
    });
    let stored = await upload();
    if (!stored.ok && (await fetch(`${base}/bucket/${encodeURIComponent(bucket)}`, { headers })).status !== 200) {
        // First upload: create the private bucket, then try once more.
        await fetch(`${base}/bucket`, {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: bucket, name: bucket, public: false })
        });
        stored = await upload();
    }
    if (!stored.ok) {
        console.error('Upload to Supabase Storage failed:', stored.status, await stored.text());
        throw Object.assign(new Error('The file could not be stored. Please try again.'), { status: 502 });
    }
    return objectPath;
}
// Older records hold /uploads paths or full https links instead of object paths.
const isObjectPath = (value) => typeof value === 'string' && value !== '' && !value.startsWith('/') && !value.startsWith('http');
/** Replaces the object paths in one column with temporary links. Other values stay as they are. */
export async function withFileLinks(rows, column, bucket) {
    const paths = rows.map((row) => row[column]).filter(isObjectPath);
    const links = new Map();
    const storage = fileStorage();
    if (storage && bucket)
        storage.bucket = bucket;
    if (paths.length && storage) {
        try {
            const response = await fetch(`${storage.base}/object/sign/${encodeURIComponent(storage.bucket)}`, {
                method: 'POST', headers: { ...storage.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 86400, paths })
            });
            if (!response.ok)
                throw new Error(`Supabase Storage returned ${response.status}`);
            for (const item of await response.json()) {
                if (item.signedURL)
                    links.set(item.path, `${storage.base}${item.signedURL}`);
            }
        }
        catch (error) {
            // The records are still useful without their files.
            console.error('File links could not be created:', error);
        }
    }
    return rows.map((row) => isObjectPath(row[column]) ? { ...row, [column]: links.get(row[column]) ?? null } : row);
}
/** Deletes the files of removed records. The records are already gone, so a failure is only logged. */
export async function removeFiles(values, bucket) {
    const prefixes = values.filter(isObjectPath);
    const storage = fileStorage();
    if (!prefixes.length || !storage)
        return;
    if (bucket)
        storage.bucket = bucket;
    try {
        const response = await fetch(`${storage.base}/object/${encodeURIComponent(storage.bucket)}`, {
            method: 'DELETE', headers: { ...storage.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes })
        });
        if (!response.ok)
            throw new Error(`Supabase Storage returned ${response.status}`);
    }
    catch (error) {
        console.error('Stored files could not be deleted:', prefixes, error);
    }
}
