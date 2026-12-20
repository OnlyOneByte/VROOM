import { m } from '#lib/paraglide/messages.js';
import type { ExpenseCategory } from './expense-categories.ts';

export function categoryDescription(category: ExpenseCategory): string {
	switch (category) {
		case 'fuel':
			return m.cat_fuel_desc();
		case 'maintenance':
			return m.cat_maintenance_desc();
		case 'financial':
			return m.cat_financial_desc();
		case 'regulatory':
			return m.cat_regulatory_desc();
		case 'enhancement':
			return m.cat_enhancement_desc();
		case 'misc':
			return m.cat_misc_desc();
	}
}
