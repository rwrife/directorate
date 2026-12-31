import { describeTextIndexContract } from '@directorate/core/testing';
import { SqliteTextIndex } from './text-index.js';

describeTextIndexContract('sqlite fts5', () => new SqliteTextIndex());
