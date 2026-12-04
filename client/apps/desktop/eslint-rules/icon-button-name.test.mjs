import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Linter } from 'eslint';

import accessibility from './icon-button-name.mjs';

const linter = new Linter();
const config = {
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
  plugins: { accessibility },
  rules: { 'accessibility/icon-button-name': 'error' },
};

const imports = "import { X, Plus as Add } from 'lucide-react'; import { Button as Action } from '@/components/ui/button';";
const verify = (code) => linter.verify(imports + code, config);

test('rejects native glyph buttons and design buttons without a name', () => {
  for (const code of [
    '<button><X /></button>;',
    '<button><svg><path /></svg></button>;',
    '<button>{open ? <X /> : <Add />}</button>;',
    '<button>{enabled && <span><X /></span>}</button>;',
    '<Action size="icon-sm" />;',
    '<Action size="icon" aria-label=""><X /></Action>;',
    '<button title="Close"><X /></button>;',
    '<button aria-label={undefined}><X /><span aria-hidden>Close</span></button>;',
  ]) {
    assert.equal(verify(code)[0]?.ruleId, 'accessibility/icon-button-name', code);
  }
});

test('preserves names provided by labels, button text, or trigger slots', () => {
  for (const code of [
    '<button aria-label={t("close")}><X /></button>;',
    '<button aria-labelledby="close-help"><X /></button>;',
    '<button><X /><span className="sr-only">Close</span></button>;',
    '<Action size="icon"><X /> Close</Action>;',
    '<PopoverTrigger asChild aria-label="Open"><button><Add /></button></PopoverTrigger>;',
    '<Action size="icon" {...props}><X /></Action>;',
    '<button><UnknownComponent /></button>;',
  ]) {
    assert.deepEqual(verify(code), [], code);
  }
});
