import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import type { BarChartModule, DrillPanelComponent, LineChart, RankingChart } from './explore-view';

export type ChartKind = 'bar' | 'line';

export class ExploreCharts {
	barChart = $state<BarChartModule>();
	lineChart = $state<LineChart>();
	chartsError = $state<{ kind: ChartKind; message: string } | null>(null);
	rankingChart = $state<RankingChart>();
	rankingError = $state<string | null>(null);
	drillPanel = $state<DrillPanelComponent>();

	importChart = async (kind: ChartKind): Promise<void> => {
		if (kind === 'bar') this.barChart = await import('./explore-bar-chart.ts');
		else this.lineChart = (await import('./explore-line-chart.ts')).AppLineChart;
		if (this.chartsError?.kind === kind) this.chartsError = null;
	};

	loadChart = async (kind: ChartKind): Promise<void> => {
		try {
			await this.importChart(kind);
		} catch (e) {
			logLoadFailure(e, `load the ${kind} chart`);
			this.chartsError = { kind, message: userFacingErrorMessage(e) };
		}
	};

	importRanking = async (): Promise<void> => {
		this.rankingChart = (await import('./explore-ranking-chart.ts')).AppBarChart;
		this.rankingError = null;
	};

	loadRanking = async (): Promise<void> => {
		try {
			await this.importRanking();
		} catch (e) {
			logLoadFailure(e, 'load the ranking chart');
			this.rankingError = userFacingErrorMessage(e);
		}
	};

	importDrillPanel = async (): Promise<void> => {
		this.drillPanel = (await import('./DrillPanel.svelte')).default;
	};
}
