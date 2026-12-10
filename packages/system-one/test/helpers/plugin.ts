// A third-party System One plugin as loadSystemOnePlugins() imports it (registry tests).
import { FakeClassifier } from "./fake-classifier.js";

export const makeClassifier = (model: string): FakeClassifier => new FakeClassifier({ model });
