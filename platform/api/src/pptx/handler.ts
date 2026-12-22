import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from 'aws-lambda';
import { createHandler, routes } from '../handler.js';
import { pptxRoutes } from './routes.js';

// A function of its own, so the existing API keeps its code and its permissions. It shares the request handling
// (token check, errors, headers), but answers only these routes.
routes.splice(0, routes.length, ...pptxRoutes);

export const createPptxHandler = createHandler;
export const handler: (event: LambdaFunctionURLEvent) => Promise<LambdaFunctionURLResult> = createHandler();
