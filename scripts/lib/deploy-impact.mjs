import { pricingInputs } from './pricing-inputs.mjs';

// One policy for both revision planning and snapshot compatibility.
// Unknown runtime files remain conservative; extend audited exceptions only
// after checking that they render prepared data rather than prepare it.
const renderOnly = new Set([
  'config/critical-classes.json',
  'src/home-boot.js',
  // Name parsing/navigation only: no catalog preparation or stored-price inputs.
  'src/search-dictionary.js',
  'src/analytics.js', 'src/boot-api.js', 'src/counter-loader.js', 'src/price-fit.js', 'src/spec-fit.js',
  // Traffic attribution and CRM request URLs never prepare catalog or prices.
  'src/analytics-acquisition.js', 'src/analytics-ai-source.js', 'src/analytics-activity.js', 'src/analytics-updates.js', 'src/analytics-plan.js',
  'src/analytics-bots.js', 'src/analytics-interaction.js', 'src/analytics-chart.js',
  'src/partner-model.js', 'src/lead-attribution.js', 'src/analytics-lead-people.js',
  'src/phone-mask.js', 'src/modal-viewport.js', 'src/auth-route.js',
  'src/model-text-load.js', 'src/model-text-imports.js', 'src/model-texts.js',
  'src/blog-text-load.js', 'src/blog-text-imports.js', 'src/blog-texts.js',
  'src/info-pages-seo.js', 'src/service-copy.js', 'src/purchase-info.js', 'src/tracking-info.js',
  'src/legal-copy.js', 'src/service-video-loading.js', 'src/vehicle-market-savings.js', 'src/market-compare.js',
]);
const operationsOnly = new Set([
  'scripts/deploy.mjs', 'scripts/deploy-plan.mjs', 'scripts/build.mjs',
  'scripts/clean-dist.mjs', 'scripts/split-css.mjs', 'scripts/precompress-dist.mjs',
  'scripts/prerender-home.mjs', 'scripts/audit-blog-images.mjs',
  'scripts/update-search-networks.py', 'scripts/warm-api.mjs',
  'scripts/lib/deploy-impact.mjs', 'scripts/lib/deploy-plan.mjs',
  'scripts/lib/pricing-inputs.mjs', 'scripts/lib/build-metrics.mjs',
  // Reports and HTTP dispatch are not imported by catalog preparation.
  'server/partners.mjs', 'scripts/provision-partner.mjs', 'db/migrations/049_partner_portal.sql', 'db/migrations/050_partner_registration_requests.sql', 'db/migrations/051_partner_registration_seen.sql', 'db/migrations/048_lead_attribution.sql',
  'server/handler.mjs', 'server/index.mjs', 'server/analytics.mjs', 'server/analytics-traffic.mjs',
  'server/analytics-reviewed-automation.mjs', 'server/analytics-catalog-automation.mjs',
  'server/analytics-lead-people.mjs', 'server/analytics-plan.mjs', 'server/abdrive/analytics.mjs',
  'server/static-page.mjs', 'server/boot-screen.mjs',
  'server/app-render.mjs', 'server/api-replay.mjs', 'server/root-inject.mjs',
  'db/migrations/045_vehicles_updated_at_index.sql',
  'db/migrations/046_catalog_read_indexes.sql',
  'db/migrations/053_analytics_single_car_visits.sql',
  'db/migrations/054_partner_request_statuses.sql',
  'db/migrations/055_partner_private_note.sql',
]);
export const developmentOnly = file => /^(tests|research|docs)\//.test(file)
  || /(^|\/)(AGENTS|README)[^/]*\.md$/.test(file);
export const presentationOnly = file => renderOnly.has(file)
  || /^src\/.*\.(jsx|tsx|css)$/.test(file)
  || /^src\/(model-texts|blog-texts)\//.test(file)
  || /^public\/.*\.(avif|webp|png|jpe?g|svg|gif|ico|woff2?|ttf|mp4|webm)$/.test(file);
export const catalogInput = file => !developmentOnly(file) && !presentationOnly(file)
  && !operationsOnly.has(file) && !file.startsWith('deploy/');
// Journal selection affects the catalog snapshot, but not the feed. The feed
// imports a literal CORE_MODELS list from social-blocks, not its journal helpers.
const catalogOnly = new Set([
  'scripts/generate-seo-pages.mjs', 'scripts/lib/catalog-build-cache.mjs',
  'scripts/lib/blog-cover.mjs', 'src/blog-posts.js', 'src/blog-social.js',
]);
export const feedInput = file => catalogInput(file) && !catalogOnly.has(file);
// These modules select homepage cards and share the existing social list. They
// change prepared catalog inputs, but never change a vehicle's delivered price.
const selectionOnly = new Set(['src/home-feed.js', 'src/social-priority-models.js']);
export const priceInput = (file, dependencies = pricingInputs()) => Boolean(dependencies?.has(file))
  || !developmentOnly(file) && !presentationOnly(file) && !operationsOnly.has(file) && (
  file.startsWith('db/migrations/') || file.startsWith('config/')
  || (!dependencies && (
    file === 'scripts/backfill-estimates.mjs' || file === 'scripts/lib/che168-parser.mjs'
    || /^src\/.*\.js$/.test(file) && !selectionOnly.has(file) && !['src/blog-posts.js','src/blog-social.js'].includes(file))));
export const duplicateInput = file => file === 'scripts/deduplicate-cross-source.mjs'
  || file === 'scripts/lib/cross-source-dedupe.mjs'
  || file.startsWith('config/') && !presentationOnly(file) || file.startsWith('db/migrations/') && !operationsOnly.has(file);
// Listener imports modules once. Unknown runtime changes still reload it;
// audited presentation/editorial/deployment changes do not.
export const botInput = file => catalogInput(file) && !catalogOnly.has(file)
  && !['scripts/lib/deploy-impact.mjs','scripts/lib/deploy-plan.mjs','scripts/lib/reuse-feed.mjs','scripts/yandex-feed.mjs'].includes(file)
  || file === 'deploy/abcars-bot.service';
