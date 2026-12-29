import assert from 'node:assert/strict';
import test from 'node:test';
import {
  databaseFailureHint,
  developmentDatabaseStartupProblem,
  isProductionDatabaseRuntime
} from './database-config.js';

const developmentEnvironment = {
  NODE_ENV: 'development',
  DATABASE_ENV: 'development',
  ALLOW_DATABASE_STARTUP: 'true',
  DATABASE_URL: 'postgresql://dev:secret@localhost:5432/erp'
};

test('allows initialization only for a valid, explicitly opted-in development database', () => {
  assert.equal(developmentDatabaseStartupProblem(developmentEnvironment), null);
});

test('blocks local initialization without explicit database designation', () => {
  const env = { ...developmentEnvironment, DATABASE_ENV: undefined };
  assert.match(developmentDatabaseStartupProblem(env) || '', /DATABASE_ENV=development/);
});

test('blocks local initialization when the URL is missing or still a template', () => {
  assert.match(
    developmentDatabaseStartupProblem({ ...developmentEnvironment, DATABASE_URL: '' }) || '',
    /DATABASE_URL is not configured/
  );
  assert.match(
    developmentDatabaseStartupProblem({
      ...developmentEnvironment,
      DATABASE_URL: 'postgresql://postgres:<YOUR_DATABASE_PASSWORD>@db.example.supabase.co/postgres'
    }) || '',
    /contains a placeholder/
  );
});

test('production runtime cannot initialize even when development flags are set', () => {
  const env = { ...developmentEnvironment, NODE_ENV: 'production', VERCEL: '1' };
  assert.equal(isProductionDatabaseRuntime(env), true);
  assert.match(developmentDatabaseStartupProblem(env) || '', /disabled in production/);
});

test('reports actionable but credential-safe connection hints', () => {
  assert.match(databaseFailureHint({ code: 'ENOTFOUND' }), /hostname could not be resolved/);
  assert.match(databaseFailureHint({ code: '28P01' }), /rejected the configured credentials/);
});
