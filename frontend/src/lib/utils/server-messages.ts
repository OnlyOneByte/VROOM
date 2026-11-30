import { setServerMessageFormatter } from './error-handling';
import { formatCurrency, formatNumber, formatNumberUpTo } from './formatters';

type Values = Record<string, unknown>;

class MissingValueError extends Error {}

function num(values: Values, key: string): number {
	const value = values[key];
	if (typeof value !== 'number' || !Number.isFinite(value)) throw new MissingValueError(key);
	return value;
}
function text(values: Values, key: string): string {
	const value = values[key];
	if (typeof value !== 'string' || value === '') throw new MissingValueError(key);
	return value;
}

const distance = (values: Values, key: string) => formatNumber(num(values, key), 0);
const money = (values: Values, key: string) => formatCurrency(num(values, key), undefined, 0);

const SERVER_MESSAGES = {
	AMOUNT_TOO_HIGH: v => `${text(v, 'field')} must be ${money(v, 'max')} or less`,
	AMOUNT_TOO_PRECISE: v =>
		num(v, 'decimals') > 0
			? `Amount "${text(v, 'amount')}" can have at most ${num(v, 'decimals')} decimal places`
			: `Amount "${text(v, 'amount')}" must be a whole number in this currency`,
	ODOMETER_TOO_HIGH: v => `Odometer must be ${distance(v, 'max')} or less`,
	VOLUME_TOO_HIGH: v => `Volume must be ${formatNumberUpTo(num(v, 'max'), 3)} or less`,
	MILEAGE_LIMIT_TOO_HIGH: v => `Mileage limit must be ${distance(v, 'max')} or less`,
	MILEAGE_BELOW_INITIAL: () => 'Mileage cannot be less than initial mileage',
	MILEAGE_NOT_AFTER_EARLIER: v =>
		`Mileage must be greater than ${distance(v, 'before')} (from earlier entry)`,
	MILEAGE_NOT_BEFORE_LATER: v =>
		`Mileage must be less than ${distance(v, 'after')} (from later entry)`,
	SPLIT_TOTAL_OUT_OF_RANGE: v =>
		`The split total must be more than 0 and at most ${money(v, 'max')}`,
	TERM_PREMIUM_TOO_HIGH: v =>
		`A term's premium can be at most ${money(v, 'max')}. Lower the monthly cost or shorten the term.`
} satisfies Record<string, (values: Values) => string>;

export type ServerMessageCode = keyof typeof SERVER_MESSAGES;

export const SERVER_MESSAGE_CODES = Object.keys(SERVER_MESSAGES) as ServerMessageCode[];

function isServerMessageCode(code: unknown): code is ServerMessageCode {
	return typeof code === 'string' && Object.hasOwn(SERVER_MESSAGES, code);
}

export function serverMessage(coded: unknown): string | null {
	if (typeof coded !== 'object' || coded === null) return null;
	const { messageCode, values } = coded as { messageCode?: unknown; values?: unknown };
	if (!isServerMessageCode(messageCode)) return null;
	const raw = typeof values === 'object' && values !== null ? (values as Values) : {};
	try {
		return SERVER_MESSAGES[messageCode](raw);
	} catch (error) {
		if (error instanceof MissingValueError) return null;
		throw error;
	}
}

export function installServerMessages(): void {
	setServerMessageFormatter(serverMessage);
}
