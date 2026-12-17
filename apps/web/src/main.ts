import { createApp } from 'vue';
import { androidChat, combineAbortSignals } from './androidChat';
import AuthRoot from './AuthRoot.vue';
import './styles.css';
import './styles/scrollbars';

if (androidChat && typeof AbortSignal.any !== 'function') AbortSignal.any = combineAbortSignals;
createApp(AuthRoot).mount('#root');
