#!/usr/bin/env bun

import { bootDatabase } from '../boot';
import { checkDatabaseHealth } from './boot.js';
import { seedDatabase } from './seed.js';

async function initializeDatabase() {
  try {
    console.log('🚀 Initializing VROOM database...');

    await bootDatabase();

    const isHealthy = await checkDatabaseHealth();
    if (!isHealthy) {
      throw new Error('Database health check failed after migration');
    }

    console.log('✅ Database initialized successfully');

    const shouldSeed = process.argv.includes('--seed');

    if (shouldSeed) {
      console.log('🌱 Seeding database with sample data...');
      await seedDatabase();
      console.log('✅ Database seeded successfully');
    } else {
      console.log('💡 To seed with sample data, run: bun src/db/init.ts --seed');
    }
  } catch (error) {
    console.error('❌ Database initialization failed:', error);
    process.exit(1);
  }
}

if (import.meta.main) {
  await initializeDatabase();
}
