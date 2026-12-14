Apache Maven version comparison

Ember's src/main/compatibility/maven-version.ts adapts ComparableVersion and
VersionRange from Apache Maven 3.6.3 and 3.8.5 under the Apache License 2.0.
The original copyright and attribution notices are preserved in the accompanying
official LICENSE and NOTICE files. SOURCES.json records their official URLs and
SHA-256 digests.

Ember changes include a TypeScript port, BigInt numeric storage, bounded inputs
and cache, and conservative uncertainty when Maven's legacy/current list rules
disagree and the installed library dialect is unknown.

Original source:
https://github.com/apache/maven/tree/maven-3.6.3/maven-artifact/src/main/java/org/apache/maven/artifact/versioning
https://github.com/apache/maven/tree/maven-3.8.5/maven-artifact/src/main/java/org/apache/maven/artifact/versioning
