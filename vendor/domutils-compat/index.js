// cheerio 1.2.0 (the latest) pins a css-select that uses domutils 3, which has
// no patched release. domutils 4 is patched but stopped re-exporting these six
// domhandler guards. Delete this package and its override once cheerio moves to
// domutils >= 4.1.0.
export * from "domutils-upstream";
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from "domhandler";
