import { workerData } from 'node:worker_threads';
import { localMeaningEncoder } from './meaningEncoder';
import { serveMeaningWorker } from './meaningWorker';

serveMeaningWorker(workerData, localMeaningEncoder(workerData.modelPath));
