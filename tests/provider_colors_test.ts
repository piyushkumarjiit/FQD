import { LAB_BRAND_PALETTES } from '../src/constants/theme';

function runTests() {
  console.log('========================================');
  console.log('  PROVIDER BRAND COLOR & SHADES TESTS   ');
  console.log('========================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, msg: string) {
    if (condition) {
      console.log(`  ✓ [PASS] ${msg}`);
      passed++;
    } else {
      console.error(`  ✗ [FAIL] ${msg}`);
      failed++;
    }
  }

  // Suite 1: Canonical Hex Definitions
  console.log('Suite 1: Canonical Lab Brand Registry Hex Codes');
  assert(LAB_BRAND_PALETTES.claude.primary.toLowerCase() === '#d97757', 'Claude is official Terracotta #d97757');
  assert(LAB_BRAND_PALETTES.chatgpt.primary.toLowerCase() === '#10a37f', 'ChatGPT is official Emerald #10a37f');
  assert(LAB_BRAND_PALETTES.gemini.primary.toLowerCase() === '#1a73e8', 'Gemini is official Google Blue #1a73e8');
  assert(LAB_BRAND_PALETTES.antigravity.primary.toLowerCase() === '#4285f4', 'Antigravity is Google AI Blue #4285f4');
  assert(LAB_BRAND_PALETTES.deepseek.primary.toLowerCase() === '#0066ff', 'DeepSeek is #0066ff');
  assert(LAB_BRAND_PALETTES.qwen.primary.toLowerCase() === '#615ced', 'Qwen is #615ced');
  assert(LAB_BRAND_PALETTES.mistral.primary.toLowerCase() === '#ff7000', 'Mistral is #ff7000');
  assert(LAB_BRAND_PALETTES.groq.primary.toLowerCase() === '#f55036', 'Groq is #f55036');
  assert(LAB_BRAND_PALETTES.cursor.primary.toLowerCase() === '#000000', 'Cursor is #000000');


  console.log(`\n========================================`);
  console.log(`SUMMARY: Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log(`========================================`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests();
