// Package all registers every site extractor. Import it for its side
// effects; the binary then serves the full rule set and the worker can run
// any derivation it claims.
package all

import (
	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/article"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/github"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/hackernews"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/reddit"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/stackexchange"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/x"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/youtube"
)

// The article fallback matches every host and goes last, so a client that
// takes the first match still prefers a site extractor.
func init() {
	extractor.Register(github.Extractor, hackernews.Extractor, reddit.Extractor, stackexchange.Extractor,
		x.Extractor, youtube.Extractor, article.Extractor)
}
