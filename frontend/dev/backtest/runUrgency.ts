import { study } from './urgencyStudy';

// Stdout only. Never rewrite the public benchmark or read historical fixtures.
console.log(JSON.stringify(study(), null, 2));
