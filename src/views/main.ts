/// <reference types="vite/client" />
import { MissionApiClient } from '../services/MissionApiClient.js';
import { NavigatorViewModel } from '../viewmodels/NavigatorViewModel.js';
import { HudConsoleView } from './HudConsoleView.js';

const apiClient = new MissionApiClient('/api');
const viewModel = new NavigatorViewModel(apiClient);
const hudView = new HudConsoleView(viewModel);

hudView.mount();
void viewModel.initialize();

function onPageHide(event: PageTransitionEvent): void {
  if (!event.persisted) hudView.dispose();
}

window.addEventListener('pagehide', onPageHide);
import.meta.hot?.dispose(() => {
  window.removeEventListener('pagehide', onPageHide);
  hudView.dispose();
});
