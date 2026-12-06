import {describe,it,expect} from 'vitest';
import {encryptSecret,decryptSecret} from '../src/integrations/config.js';

describe('integration secret storage',()=>{
  it('round trips encrypted values without exposing plaintext format',()=>{
    const previous=process.env.INTEGRATION_ENCRYPTION_KEY;process.env.INTEGRATION_ENCRYPTION_KEY='test-key-with-at-least-32-characters';
    const value=encryptSecret('smtp-password');expect(value).not.toContain('smtp-password');expect(decryptSecret(value)).toBe('smtp-password');if(previous===undefined)delete process.env.INTEGRATION_ENCRYPTION_KEY;else process.env.INTEGRATION_ENCRYPTION_KEY=previous;
  });
});
