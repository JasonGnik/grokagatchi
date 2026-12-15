import XCTest
@testable import GrokagatchiKit

final class KitTests: XCTestCase {
    private func fixture() throws -> Summary { try Resources.load("summary.demo") }

    func testSubagentNounPluralises() {
        XCTAssertEqual(subagentNoun(0), "subagents")
        XCTAssertEqual(subagentNoun(1), "subagent")
        XCTAssertEqual(subagentNoun(3), "subagents")
    }

    func testSchemaAndFutureValues() throws {
        let summary = try fixture()
        XCTAssertEqual(summary.schemaVersion, 6)
        XCTAssertEqual(summary.counts.agents, 9)
        XCTAssertEqual(summary.agents.last?.recentLog.first?.kind, .unknown("stargaze"))
        let health: Health = try Resources.load("health.demo")
        XCTAssertTrue(health.ok)
        XCTAssertNil(health.warnings)
        let data = Data(#""hibernating""#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(AgentState.self, from: data), .unknown("hibernating"))
        XCTAssertEqual(try JSONDecoder().decode(Provider.self, from: data), .unknown("hibernating"))
    }

    func testRootsAndHelpers() throws {
        var f = try fixture()
        f.agents[0].state = .thinking
        f.agents[1].parentId = nil
        let snapshot = Snapshot(f, at: Date())
        XCTAssertEqual(snapshot.bots.map(\.id), ["Starpatch", "Moonkit", "Garden Planner"])
        XCTAssertEqual(snapshot.bots.map(\.working), [2, 1, 0])
        XCTAssertEqual(snapshot.glance.helpers, 3)
        XCTAssertEqual(snapshot.session("demo-tree")?.helpers.map(\.name), ["Bitbug", "Quillbit"])
        XCTAssertEqual(snapshot.session("demo-Zipzap")?.depth, 1)
        XCTAssertEqual(snapshot.sessions.count, 6)
        XCTAssertEqual(snapshot.weekly.first?.percent, 34)
    }

    func testProjectAndNestedHelper() throws {
        var f = try fixture()
        f.agents[0].bot = nil
        f.agents[0].cwd = "/code/Garden Planner/"
        f.agents[2].parentId = "demo-Bitbug"
        f.agents[0].plainActivity = " "
        let snapshot = Snapshot(f, at: Date())
        XCTAssertEqual(snapshot.session("demo-tree")?.now, "Drawing star map")
        XCTAssertEqual(snapshot.session("demo-Quillbit")?.bot, "Garden Planner")
        XCTAssertEqual(snapshot.session("demo-Quillbit")?.depth, 2)
        XCTAssertEqual(snapshot.session("demo-Bitbug")?.helpers.first?.name, "Quillbit")
        XCTAssertTrue(snapshot.bots.contains { $0.id == "Garden Planner" })
    }

    func testTokenSplit() throws {
        var f = try fixture()
        let usage = Snapshot(f, at: Date()).usage
        XCTAssertEqual(usage.total, 146400)
        XCTAssertEqual(usage.fresh, 72600)
        XCTAssertEqual(usage.cached, 73800)
        XCTAssertEqual(usage.reasoning, 2880)
        f.agents[0].tokens.source = .dbTotal
        let db = Snapshot(f, at: Date()).usage
        XCTAssertEqual(db.total, usage.total)
        XCTAssertEqual(db.fresh, usage.fresh - f.agents[0].tokens.newTokens)
        XCTAssertTrue(db.incomplete)
    }

    func testCompletionEdges() throws {
        var f = try fixture()
        let before = Baseline(Snapshot(f, at: Date()))
        XCTAssertTrue(before.completions(after: nil).isEmpty)
        f.agents[0].state = .done
        let partial = Baseline(Snapshot(f, at: Date()))
        XCTAssertEqual(partial.completions(after: before), ["Session feat/star-map finished"])
        f.agents[3].state = .done
        let finalState = Baseline(Snapshot(f, at: Date()))
        XCTAssertEqual(finalState.completions(after: partial), ["Session fix/auto-save finished", "Starpatch finished working"])
        XCTAssertTrue(finalState.completions(after: finalState).isEmpty)
        f.agents.removeAll()
        XCTAssertTrue(Baseline(Snapshot(f, at: Date())).completions(after: before).isEmpty)
    }

    func testAddressAndLinks() throws {
        let host = "your-box.your-tailnet.ts.net"
        for scheme in ["https", "http"] {
            let url = "\(scheme)://\(host)"
            XCTAssertEqual(try FeedClient("\(url)/nested/summary/").base.absoluteString, url)
            XCTAssertEqual(try FeedClient(" \(url)/// ").base.absoluteString, url)
        }
        for bad in ["", "ftp://example.org", "file:///code", "https://", host, "https://\(host)?query", "https://\(host)#path"] {
            XCTAssertThrowsError(try FeedClient(bad))
        }
        let url = try XCTUnwrap(DeepLink.url(bot: nil, session: "a/b ?"))
        XCTAssertEqual(url.absoluteString, "grokagatchi://session/a%2Fb%20%3F")
    }

    func testOfflineDemo() throws {
        let date = Date(timeIntervalSince1970: 1_800_012_345)
        let a = try Demo.snapshot(tick: 3, at: date)
        let b = try Demo.snapshot(tick: 3, at: date)
        XCTAssertEqual(a.glance.checkedAt, date)
        XCTAssertEqual(a.glance, b.glance)
        XCTAssertEqual(a.glance.now, "Checking map tiles")
        XCTAssertEqual(a.glance.tokens, 146940)
        XCTAssertEqual(a.session("demo-tree")?.log.count, 4)
        XCTAssertEqual(a.bots.map(\.id), ["Starpatch", "Moonkit", "Garden Planner"])
    }

    func testDeepLinkParsing() throws {
        let bot = try XCTUnwrap(URL(string: "grokagatchi://bot/Garden%20Planner"))
        let session = try XCTUnwrap(URL(string: "grokagatchi://session/demo-tree"))
        XCTAssertEqual(DeepLink(bot), .bot("Garden Planner"))
        XCTAssertEqual(DeepLink(session), .session("demo-tree"))
        let escaped = try XCTUnwrap(DeepLink.url(bot: nil, session: "a/b ?"))
        XCTAssertEqual(DeepLink(escaped), .session("a/b ?"))
        for bad in ["grokagatchi://session/", "grokagatchi://other/name", "https://bot/name"] {
            XCTAssertNil(DeepLink(try XCTUnwrap(URL(string: bad))))
        }
    }

    func testPetMood() throws {
        var feed = try fixture()
        let date = Date(timeIntervalSince1970: 100)
        let snapshot = Snapshot(feed, at: date)
        XCTAssertEqual(snapshot.glance.tiles.map(\.mood), [.working, .working, .sleeping])
        let garden = try XCTUnwrap(snapshot.bots.first { $0.id == "Garden Planner" })
        XCTAssertFalse(garden.sessions.isEmpty)
        XCTAssertTrue(garden.sessions.allSatisfy(\.done))
        feed.agents[0].state = .idle
        feed.agents[3].state = .done
        let star = Snapshot(feed, at: date).bots.first { $0.id == "Starpatch" }
        XCTAssertEqual(star?.mood, .idle)
    }

    func testCompletionDeliveredOnceAcrossChecks() throws {
        var feed = try fixture()
        let working = Baseline(Snapshot(feed, at: Date(timeIntervalSince1970: 100)))
        feed.agents[5].state = .done
        let finished = Baseline(Snapshot(feed, at: Date(timeIntervalSince1970: 105)))
        let repeated = Baseline(Snapshot(feed, at: Date(timeIntervalSince1970: 110)))
        let messages = finished.completions(after: working)
        XCTAssertEqual(messages.count, 2)
        XCTAssertTrue(messages.contains("Moonkit finished working"))
        XCTAssertTrue(repeated.completions(after: finished).isEmpty)
    }

    func testActivityUsesNewestWorkingRoot() throws {
        var feed = try fixture()
        let date = Date(timeIntervalSince1970: 100)
        func content() -> GrokagatchiActivityAttributes.ContentState {
            GrokagatchiActivityAttributes.ContentState(Snapshot(feed, at: date).glance)
        }
        XCTAssertEqual(content().session, "demo-tree")
        feed.agents.reverse()
        XCTAssertEqual(content().session, "demo-tree")
        for i in feed.agents.indices {
            switch feed.agents[i].id {
            case "demo-readme": feed.agents[i].lastActivityMs += 1
            case "demo-Bitbug", "demo-timeout": feed.agents[i].lastActivityMs = Int.max
            default: break
            }
        }
        let state = content()
        XCTAssertEqual(state.session, "demo-readme")
        XCTAssertEqual(state.bot, "Moonkit")
        XCTAssertEqual(state.now, "Writing a guide")
        XCTAssertEqual(state.checkedAt, date)
    }

    func testSpritePool() throws {
        let catalog = try XCTUnwrap(Sprites.catalog)
        XCTAssertEqual(catalog.key(for: "Starpatch"), "scout")
        XCTAssertEqual(catalog.key(for: "Moonkit"), "music")
        for key in Sprites.pool {
            let sprite = try XCTUnwrap(catalog.bots[key])
            XCTAssertEqual(sprite.body.count, 10)
            XCTAssertEqual(sprite.legs_a.count, 2)
            XCTAssertEqual(sprite.legs_b.count, 2)
        }
    }

    func testActivityFreshness() throws {
        let date = Date(timeIntervalSince1970: 100)
        let snapshot = Snapshot(try fixture(), at: date)
        let state = GrokagatchiActivityAttributes.ContentState(snapshot.glance)
        XCTAssertEqual(state.working, 3)
        XCTAssertEqual(state.helpers, 3)
        XCTAssertEqual(state.tokens, 146400)
        XCTAssertEqual(state.now, "Drawing star map")
        XCTAssertEqual(state.staleDate, Date(timeIntervalSince1970: 220))
    }
}
