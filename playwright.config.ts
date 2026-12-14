import {defineConfig} from '@playwright/test';
export default defineConfig({testDir:'./tests/e2e',timeout:60000,expect:{timeout:15000},workers:1,reporter:[['list'],['html',{open:'never'}]],use:{trace:'retain-on-failure',screenshot:'only-on-failure'}});
