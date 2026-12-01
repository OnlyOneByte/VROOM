export type MessageValues = Readonly<Record<string, number | string>>;

const MESSAGE_TEXT = {
  AMOUNT_TOO_HIGH: ({ field, max }) => `${field} must be ${max} or less`,
  AMOUNT_TOO_PRECISE: ({ amount, decimals }) =>
    Number(decimals) > 0
      ? `Amount "${amount}" can have at most ${decimals} decimal places`
      : `Amount "${amount}" must be a whole number in this currency`,
  ODOMETER_TOO_HIGH: ({ max }) => `Odometer must be ${max} or less`,
  VOLUME_TOO_HIGH: ({ max }) => `Volume must be ${max} or less`,
  MILEAGE_LIMIT_TOO_HIGH: ({ max }) => `Mileage limit must be ${max} or less`,
  MILEAGE_BELOW_INITIAL: () => 'Mileage cannot be less than initial mileage',
  MILEAGE_NOT_AFTER_EARLIER: ({ before }) =>
    `Mileage must be greater than ${before} (from earlier entry)`,
  MILEAGE_NOT_BEFORE_LATER: ({ after }) => `Mileage must be less than ${after} (from later entry)`,
  SPLIT_TOTAL_OUT_OF_RANGE: ({ max }) => `The split total must be more than 0 and at most ${max}`,
  TERM_PREMIUM_TOO_HIGH: ({ max }) =>
    `A term's premium can be at most ${max}. Lower the monthly cost or shorten the term.`,
} satisfies Record<string, (values: MessageValues) => string>;

export type MessageCode = keyof typeof MESSAGE_TEXT;

export interface CodedMessage {
  message: string;
  messageCode: MessageCode;
  values: MessageValues;
}

export function codedMessage(messageCode: MessageCode, values: MessageValues = {}): CodedMessage {
  return { message: MESSAGE_TEXT[messageCode](values), messageCode, values };
}

const BY_SCHEMA_TEXT = new Map<string, CodedMessage>();

export function schemaMessage(messageCode: MessageCode, values: MessageValues = {}): string {
  const coded = codedMessage(messageCode, values);
  BY_SCHEMA_TEXT.set(coded.message, coded);
  return coded.message;
}

export function codeForText(
  text: string
): Pick<CodedMessage, 'messageCode' | 'values'> | undefined {
  const coded = BY_SCHEMA_TEXT.get(text);
  return coded && { messageCode: coded.messageCode, values: coded.values };
}

export function withMessageCodes<Issue extends { message: string }>(issues: readonly Issue[]) {
  return issues.map((issue) => {
    const coded = codeForText(issue.message);
    return coded ? { ...issue, ...coded } : issue;
  });
}
