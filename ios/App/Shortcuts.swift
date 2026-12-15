import AppIntents
import GrokagatchiKit

struct BotEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Bot"
    static var defaultQuery = BotQuery()
    let id: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(id)") }
}

struct BotQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [BotEntity] {
        let all = try await suggestedEntities()
        return all.filter { identifiers.contains($0.id) }
    }

    func suggestedEntities() async throws -> [BotEntity] {
        SharedSnapshotStore.shared.glance?.tiles.map { BotEntity(id: $0.id) } ?? []
    }
}

struct OpenBotIntent: AppIntent {
    static var title: LocalizedStringResource = "Open bot"
    static var openAppWhenRun = true
    @Parameter(title: "Bot") var bot: BotEntity

    @MainActor
    func perform() async throws -> some IntentResult {
        Monitor.shared.path = [.bot(bot.id)]
        return .result()
    }
}

struct WorkingIntent: AppIntent {
    static var title: LocalizedStringResource = "How many agents are working?"

    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let glance = SharedSnapshotStore.shared.glance else {
            return .result(dialog: "Open Grokagatchi to check your feed first.")
        }
        return .result(dialog: "At the last check, \(glance.working) sessions and \(glance.helpers) \(subagentNoun(glance.helpers)) \(glance.helpers == 1 ? "was" : "were") working.")
    }
}

struct CrewShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: WorkingIntent(), phrases: [
            "How many agents are working in \(.applicationName)"
        ], shortTitle: "Working agents", systemImageName: "sparkles")
        AppShortcut(intent: OpenBotIntent(), phrases: [
            "Open \(.applicationName) bot \(\.$bot)"
        ], shortTitle: "Open bot", systemImageName: "square.grid.2x2")
    }
}
