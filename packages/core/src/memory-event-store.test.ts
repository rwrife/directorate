import { MemoryEventStore } from './memory-event-store.js';
import { describeEventStoreContract } from './testing/event-store-contract.js';

describeEventStoreContract('memory', () => new MemoryEventStore());
