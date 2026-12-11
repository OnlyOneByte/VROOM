import type { Vehicle, AppState, Notification } from '../types/index.js';

const initialState: AppState = {
	vehicles: [],
	isLoading: false,
	notifications: []
};

function createAppStore() {
	let state = $state<AppState>({ ...initialState });
	let toastDismissals = $state<(string | undefined)[]>([]);
	let addExpenseQuery = $state('');
	let errorsMutedUntil = 0;

	return {
		get addExpenseQuery() {
			return addExpenseQuery;
		},

		setAddExpenseQuery(query: string) {
			addExpenseQuery = query;
		},

		get vehicles() {
			return state.vehicles;
		},
		get isLoading() {
			return state.isLoading;
		},
		get notifications() {
			return state.notifications;
		},

		get toastDismissals() {
			return toastDismissals;
		},

		dismissToast(toastId: string) {
			toastDismissals = [...toastDismissals, toastId];
		},

		clearToastDismissals() {
			toastDismissals = [];
		},

		setVehicles(vehicles: Vehicle[]) {
			state.vehicles = vehicles;
		},

		addVehicle(vehicle: Vehicle) {
			state.vehicles = [...state.vehicles, vehicle];
		},

		updateVehicle(vehicleId: string, updates: Partial<Vehicle>) {
			state.vehicles = state.vehicles.map(v => (v.id === vehicleId ? { ...v, ...updates } : v));
		},

		removeVehicle(vehicleId: string) {
			state.vehicles = state.vehicles.filter(v => v.id !== vehicleId);
		},

		clearVehicles() {
			state.vehicles = [];
		},

		setLoading(isLoading: boolean) {
			state.isLoading = isLoading;
		},

		addNotification(notification: Omit<Notification, 'id'>) {
			if (notification.type === 'error' && !notification.urgent && Date.now() < errorsMutedUntil)
				return;
			const newNotification: Notification = {
				...notification,
				id: crypto.randomUUID(),
				duration: notification.duration ?? 5000,
				timestamp: Date.now()
			};
			state.notifications = [...state.notifications, newNotification];
		},

		removeNotification(id: string) {
			state.notifications = state.notifications.filter(n => n.id !== id);
		},

		clearNotifications() {
			state.notifications = [];
		},

		muteErrors(ms: number) {
			errorsMutedUntil = Date.now() + ms;
		},

		showSuccess(message: string, duration?: number) {
			this.addNotification({ type: 'success', message, duration });
		},

		showError(message: string, duration?: number) {
			this.addNotification({ type: 'error', message, duration: duration ?? 8000 });
		},

		showWarning(message: string, duration?: number) {
			this.addNotification({ type: 'warning', message, duration: duration ?? 6000 });
		},

		showInfo(message: string, duration?: number) {
			this.addNotification({ type: 'info', message, duration });
		},

		reset() {
			state = { ...initialState };
			errorsMutedUntil = 0;
			toastDismissals = [undefined];
		}
	};
}

export const appStore = createAppStore();
