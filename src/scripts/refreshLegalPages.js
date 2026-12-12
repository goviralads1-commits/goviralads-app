/**
 * Migration Script: Refresh Legal Pages
 *
 * Purpose: force-updates the legal page documents in the database with the
 * canonical default content from src/config/legalDefaults.js.
 *
 * This is needed because LegalPage.ensureDefaults() only inserts missing
 * documents — it never updates an existing one. Any legal page seeded before
 * the current content was written (including pages still carrying obsolete
 * legacy branding) will therefore keep its old text until this script runs.
 *
 * What it changes:  title, content, metaDescription, lastUpdated
 * What it preserves: isPublished (admin publish state), updatedBy (attribution)
 *
 * SAFETY: the script is DRY-RUN by default. Nothing is written unless you pass
 * --apply. This prevents an accidental production content change.
 *
 * Usage:
 *   node src/scripts/refreshLegalPages.js            # dry run, no writes
 *   node src/scripts/refreshLegalPages.js --apply    # write to the database
 *   node src/scripts/refreshLegalPages.js --slug=privacy-policy --apply
 */

require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const LegalPage = require('../models/LegalPage');
const { normalizeLegalContent } = require('../services/legalContentService');

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const slugArg = argv.find((a) => a.startsWith('--slug='));
const ONLY_SLUG = slugArg ? slugArg.split('=')[1].trim() : null;

/** Obsolete pre-rebrand product names that must not survive in stored content. */
const LEGACY_BRAND = /TaskFlow\s*[-_]?\s*Pro|taskflowpro\.com/i;

/** Markers that are still unresolved in the canonical content. */
function countMarkers(text) {
  const matches = String(text || '').match(/\[CONFIRM(?:\s+REQUIRED)?[:\s][^\[\]]*\]/gi);
  return matches ? matches.length : 0;
}

async function run() {
  console.log('=== Legal Pages Migration Script ===');
  console.log(`Mode: ${APPLY ? 'APPLY (will write to the database)' : 'DRY RUN (no writes)'}`);
  console.log(`Target: ${process.env.MONGODB_URI ? 'MONGODB_URI from environment' : 'NOT CONFIGURED'}`);
  if (ONLY_SLUG) console.log(`Slug filter: ${ONLY_SLUG}`);

  const defaults = LegalPage.getDefaults().filter((p) => !ONLY_SLUG || p.slug === ONLY_SLUG);
  if (defaults.length === 0) {
    console.error(`No matching slug for "${ONLY_SLUG}". Aborting.`);
    process.exit(1);
  }

  console.log('\nConnecting to database...');
  await connectDB();

  console.log('\nProcessing legal pages...\n');

  let updated = 0;
  let created = 0;
  let unchanged = 0;

  for (const page of defaults) {
    const existing = await LegalPage.findOne({ slug: page.slug });

    const publicMarkers = countMarkers(normalizeLegalContent(page.content));
    console.log(`[${existing ? 'EXISTS' : 'MISSING'}] ${page.slug}`);
    console.log(`  Title: ${existing ? `${existing.title} -> ${page.title}` : page.title}`);
    console.log(`  Content length: ${(existing?.content || '').length} -> ${page.content.length} chars`);
    console.log(`  Legacy brand refs in stored content: ${LEGACY_BRAND.test(existing?.content || '') ? 'YES' : 'no'}`);
    console.log(`  Unresolved [CONFIRM] markers visible on the published page: ${publicMarkers}`);

    if (existing && existing.content === page.content && existing.title === page.title
        && existing.metaDescription === page.metaDescription) {
      unchanged++;
      console.log('  -> already up to date\n');
      continue;
    }

    if (!APPLY) {
      console.log('  -> would be written (pass --apply to write)\n');
      continue;
    }

    const result = await LegalPage.findOneAndUpdate(
      { slug: page.slug },
      {
        $set: {
          title: page.title,
          content: page.content,
          metaDescription: page.metaDescription,
          lastUpdated: new Date(),
        },
        // A page that does not exist yet must end up publicly reachable,
        // otherwise a required URL stays 404 after this migration creates it.
        // Existing documents keep their own publish state.
        $setOnInsert: { isPublished: true },
      },
      { upsert: true, new: true }
    );

    if (existing) {
      updated++;
      console.log(`  -> UPDATED (${result.content.length} chars)\n`);
    } else {
      created++;
      console.log(`  -> CREATED (${result.content.length} chars)\n`);
    }
  }

  console.log('=== Complete ===');
  console.log(`Updated: ${updated}`);
  console.log(`Created: ${created}`);
  console.log(`Unchanged: ${unchanged}`);
  console.log(`Processed: ${defaults.length}`);
  if (!APPLY) console.log('\nDRY RUN — no changes were written. Re-run with --apply to write.');

  await mongoose.disconnect();
  console.log('\nDatabase disconnected. Safe to exit.');
}

run().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
