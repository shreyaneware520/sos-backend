export function isProductionDatabaseRuntime(env = process.env) {
    return env.VERCEL === '1' || env.NODE_ENV === 'production';
}
export function developmentDatabaseStartupProblem(env = process.env) {
    if (isProductionDatabaseRuntime(env))
        return 'Automatic database initialization is disabled in production.';
    if (env.NODE_ENV !== 'development')
        return 'Set NODE_ENV=development for local database initialization.';
    if (env.DATABASE_ENV !== 'development')
        return 'Set DATABASE_ENV=development only for the approved development database.';
    if (env.ALLOW_DATABASE_STARTUP !== 'true')
        return 'Set ALLOW_DATABASE_STARTUP=true to initialize the approved development database.';
    const connectionString = env.DATABASE_URL?.trim();
    if (!connectionString)
        return 'DATABASE_URL is not configured in unified-backend/.env.';
    if (/(?:YOUR_DATABASE|your-project|<[^>]+>)/i.test(connectionString)) {
        return 'DATABASE_URL still contains a placeholder. Set the approved development PostgreSQL URL.';
    }
    try {
        const url = new URL(connectionString);
        if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
            return 'DATABASE_URL must be a PostgreSQL connection URL with a host and database name.';
        }
    }
    catch {
        return 'DATABASE_URL is not a valid PostgreSQL connection URL.';
    }
    return null;
}
export function databaseErrorCode(error) {
    if (error && typeof error === 'object') {
        const value = error;
        if (typeof value.code === 'string')
            return value.code;
        if (typeof value.cause?.code === 'string')
            return value.cause.code;
    }
    return 'unknown';
}
export function databaseFailureHint(error) {
    const code = databaseErrorCode(error);
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        return 'The database hostname could not be resolved. Verify the current database connection string and that the Supabase project is active.';
    }
    if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') {
        return 'The database host could not be reached. Check the host, port, and network access.';
    }
    if (code === '28P01' || code === '28000') {
        return 'The database rejected the configured credentials or user permissions.';
    }
    if (code === '3D000')
        return 'The configured database name does not exist.';
    if (code === 'SCHEMA_MISSING')
        return 'Required ERP tables are missing. Run the approved development initialization or prepare the production schema separately.';
    return 'Database connection or schema validation failed. Check the backend log for the sanitized error code.';
}
