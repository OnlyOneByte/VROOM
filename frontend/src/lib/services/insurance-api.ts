import type {
	CreateClaimRequest,
	CreatePolicyRequest,
	CreateTermRequest,
	InsuranceClaim,
	InsurancePolicy,
	PaginatedResponse,
	Photo,
	PremiumRecalculation,
	UpdateClaimRequest,
	UpdatePolicyRequest,
	UpdateTermRequest
} from '#lib/types/index.ts';
import { userTimeZone } from './analytics-api';
import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';
import { entityPhotos } from './photo-api';

export const insuranceApi = {
	async getAllPolicies(): Promise<InsurancePolicy[]> {
		return apiClient.get<InsurancePolicy[]>('/insurance');
	},

	async getPoliciesForVehicle(vehicleId: string): Promise<InsurancePolicy[]> {
		return apiClient.get<InsurancePolicy[]>(`/insurance/vehicles/${vehicleId}/policies`);
	},

	async getPolicy(policyId: string): Promise<InsurancePolicy> {
		return apiClient.get<InsurancePolicy>(`/insurance/${policyId}`);
	},

	async confirmCarriedOverCoverages(policyId: string): Promise<InsurancePolicy> {
		return apiClient.post<InsurancePolicy>(`/insurance/${policyId}/coverages/confirm`);
	},

	async createPolicy(data: CreatePolicyRequest): Promise<InsurancePolicy> {
		return apiClient.post<InsurancePolicy>('/insurance', { ...data, timeZone: userTimeZone() });
	},

	async updatePolicy(policyId: string, data: UpdatePolicyRequest): Promise<InsurancePolicy> {
		return apiClient.put<InsurancePolicy>(`/insurance/${policyId}`, data);
	},

	async deletePolicy(policyId: string): Promise<void> {
		await apiClient.delete(`/insurance/${policyId}`);
	},

	async addTerm(policyId: string, term: CreateTermRequest): Promise<InsurancePolicy> {
		return apiClient.post<InsurancePolicy>(`/insurance/${policyId}/terms`, {
			...term,
			timeZone: userTimeZone()
		});
	},

	async updateTerm(
		policyId: string,
		termId: string,
		data: UpdateTermRequest
	): Promise<InsurancePolicy> {
		return apiClient.put<InsurancePolicy>(`/insurance/${policyId}/terms/${termId}`, {
			...data,
			timeZone: userTimeZone()
		});
	},

	async deleteTerm(policyId: string, termId: string): Promise<InsurancePolicy> {
		return apiClient.delete<InsurancePolicy>(`/insurance/${policyId}/terms/${termId}`);
	},

	async getPremiumRecalculations(policyId: string): Promise<PremiumRecalculation[]> {
		const query = buildQueryString({ timeZone: userTimeZone() });
		return apiClient.get<PremiumRecalculation[]>(
			`/insurance/${policyId}/premium-recalculations${query}`
		);
	},

	async confirmPremiumRecalculation(
		policyId: string,
		recalculation: PremiumRecalculation
	): Promise<InsurancePolicy> {
		return apiClient.post<InsurancePolicy>(
			`/insurance/${policyId}/terms/${recalculation.termId}/premium-recalculation`,
			{
				timeZone: userTimeZone(),
				revision: recalculation.revision,
				storedPremium: recalculation.storedPremium,
				recalculatedPremium: recalculation.recalculatedPremium
			}
		);
	},

	getEntityDocuments(
		entityType: string,
		entityId: string,
		params?: { limit?: number; offset?: number }
	): Promise<PaginatedResponse<Photo>> {
		return entityPhotos(entityType, entityId).list(params);
	},

	uploadEntityDocument(entityType: string, entityId: string, file: File): Promise<Photo> {
		return entityPhotos(entityType, entityId).upload(file);
	},

	deleteEntityDocument(entityType: string, entityId: string, photoId: string): Promise<void> {
		return entityPhotos(entityType, entityId).remove(photoId);
	},

	getEntityDocumentThumbnailUrl(entityType: string, entityId: string, photoId: string): string {
		return entityPhotos(entityType, entityId).thumbnailUrl(photoId);
	},

	async getClaims(policyId: string): Promise<InsuranceClaim[]> {
		return apiClient.get<InsuranceClaim[]>(`/insurance/${policyId}/claims`);
	},

	async createClaim(policyId: string, data: CreateClaimRequest): Promise<InsuranceClaim> {
		return apiClient.post<InsuranceClaim>(`/insurance/${policyId}/claims`, data);
	},

	async updateClaim(
		policyId: string,
		claimId: string,
		data: UpdateClaimRequest
	): Promise<InsuranceClaim> {
		return apiClient.put<InsuranceClaim>(`/insurance/${policyId}/claims/${claimId}`, data);
	},

	async deleteClaim(policyId: string, claimId: string): Promise<void> {
		await apiClient.delete(`/insurance/${policyId}/claims/${claimId}`);
	}
};
