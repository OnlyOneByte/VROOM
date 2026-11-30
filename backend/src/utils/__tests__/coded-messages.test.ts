import { describe, expect, test } from 'bun:test';
import { codedMessage, schemaMessage, withMessageCodes } from '../coded-messages';

describe('coded messages', () => {
  test('the server text is a plain-digits fallback, and the code and raw values travel with it', () => {
    expect(codedMessage('MILEAGE_NOT_AFTER_EARLIER', { before: 12_345 })).toEqual({
      message: 'Mileage must be greater than 12345 (from earlier entry)',
      messageCode: 'MILEAGE_NOT_AFTER_EARLIER',
      values: { before: 12_345 },
    });
  });

  test('a schema issue gets the code of the message it carries', () => {
    const message = schemaMessage('AMOUNT_TOO_HIGH', { field: 'Deductible', max: 50_000 });
    expect(message).toBe('Deductible must be 50000 or less');
    const issues: unknown[] = withMessageCodes([{ message, path: ['deductible'] }]);
    expect(issues).toEqual([
      {
        message,
        path: ['deductible'],
        messageCode: 'AMOUNT_TOO_HIGH',
        values: { field: 'Deductible', max: 50_000 },
      },
    ]);
  });

  test('an issue whose text was never registered passes through unchanged', () => {
    const issue = { message: 'Too big', path: ['odometer'] };
    expect(withMessageCodes([issue])).toEqual([issue]);
  });
});
