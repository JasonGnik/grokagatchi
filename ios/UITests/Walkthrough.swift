import XCTest

final class Walkthrough: XCTestCase {
    func testScreens() throws {
        continueAfterFailure = false
        let app = XCUIApplication()

        @discardableResult
        func wait(_ element: XCUIElement) -> XCUIElement {
            XCTAssertTrue(element.waitForExistence(timeout: 20), "Missing \(element)")
            return element
        }

        func element(_ id: String) -> XCUIElement {
            wait(app.descendants(matching: .any).matching(identifier: id).firstMatch)
        }

        func back() {
            wait(app.navigationBars.buttons.firstMatch).tap()
        }

        func capture(_ name: String, delay: TimeInterval = 0.65) {
            Thread.sleep(forTimeInterval: delay)
            let shot = XCUIScreen.main.screenshot()
            let attachment = XCTAttachment(screenshot: shot)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
            if let folder = ProcessInfo.processInfo.environment["SCREENSHOT_DIR"], !folder.isEmpty {
                let directory = URL(fileURLWithPath: folder, isDirectory: true)
                do {
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    try shot.pngRepresentation.write(to: directory.appendingPathComponent(name + ".png"))
                } catch {
                    print("Direct export unavailable. Recover \(name) from the test bundle. \(error)")
                }
            }
        }

        app.launchArguments = ["-resetOnboarding", "-demoOnboarding"]
        app.launch()
        _ = element("welcome")
        capture("01-onboarding")
        app.terminate()

        app.launchArguments = ["-demo"]
        app.launch()
        let star = element("bot-Starpatch")
        XCTAssertFalse(app.staticTexts["Drawing star map"].exists)
        capture("02-home")
        XCTAssertTrue(element("bot-Garden Planner").label.contains("Resting"))
        element("pet-Starpatch").tap()
        capture("11-pet-reaction", delay: 0.1)
        star.tap()
        let tree = element("session-demo-tree")
        _ = element("session-demo-Bitbug")
        capture("03-bot")
        tree.tap()
        _ = element("now")
        capture("04-session")
        back()
        _ = element("session-demo-tree")
        back()
        element("tokens").tap()
        wait(app.navigationBars["Tokens"])
        capture("05-tokens")
        back()
        element("settings").tap()
        let gallery = element("widgetGallery")
        capture("06-settings")
        gallery.tap()
        _ = element("galleryHome")
        capture("07-widgets")
        app.swipeUp()
        _ = element("galleryLock")
        capture("08-activity")
        app.terminate()

        app.launchArguments = ["-demo", "-dark"]
        app.launch()
        _ = element("bot-Starpatch")
        capture("09-home-dark")
        app.terminate()

        app.launchArguments = ["-demo", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        app.launch()
        let largeStar = element("bot-Starpatch")
        capture("12-home-large-text")
        largeStar.tap()
        _ = element("session-demo-tree")
        capture("13-bot-large-text")
        app.terminate()

        if #available(iOS 16.4, *) {
            app.launchArguments = ["-demo"]
            app.launch()
            _ = element("bot-Starpatch")
            app.open(try XCTUnwrap(URL(string: "grokagatchi://session/demo-tree")))
            _ = element("now")
            wait(app.navigationBars["feat/star-map"])
            capture("14-session-link")
        }
    }
}
