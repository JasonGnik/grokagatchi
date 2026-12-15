import SwiftUI

struct Sprites: Decodable {
    struct CharacterSpec: Decodable {
        let name, color, dark, eye_style: String
        let eyes: [[Int]]
        let body, legs_a, legs_b: [String]
    }
    let palette: [String: String]
    let bots: [String: CharacterSpec]
    static let catalog: Sprites? = try? Resources.load("sprites")
    static let pool = ["career", "redwood", "dyson", "music", "smb", "kc", "scout", "planner", "painter", "cog", "chat", "coin", "radio"]

    func key(for name: String) -> String {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let match = bots.first(where: { $0.value.name.lowercased() == clean }) { return match.key }
        var hash: UInt32 = 2166136261
        for scalar in name.unicodeScalars {
            let first = scalar.value < 65536 ? scalar.value : 0xd800 + ((scalar.value - 65536) >> 10)
            hash = (hash ^ first) &* 16777619
        }
        return Self.pool[Int(hash) % Self.pool.count]
    }
}

private extension Color {
    init(pixel: String) {
        let bits = UInt32(pixel.dropFirst(), radix: 16) ?? 0
        self.init(red: Double(bits >> 16) / 255, green: Double(bits >> 8 & 255) / 255, blue: Double(bits & 255) / 255)
    }
}

public struct Pet: View {
    let name: String
    let mood: PetMood
    let animated: Bool
    @Environment(\.accessibilityReduceMotion) private var reduce
    @State private var jumped = false
    @State private var reacting = false

    public init(_ name: String, mood: PetMood, animated: Bool = false) {
        self.name = name
        self.mood = mood
        self.animated = animated
    }

    public var body: some View {
        Group {
            if animated && !reduce && mood != .sleeping {
                TimelineView(.periodic(from: .now, by: mood == .working ? 0.2 : 0.55)) { context in
                    pixels(Int(context.date.timeIntervalSince1970 / (mood == .working ? 0.2 : 0.55)))
                }
            } else {
                pixels(0)
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .opacity(mood == .sleeping ? 0.58 : 1)
        .overlay(alignment: .topTrailing) {
            if reacting {
                Image(systemName: "heart.fill").foregroundStyle(.pink)
                    .font(.system(size: 21)).offset(x: 4, y: -8)
            } else if mood == .sleeping {
                Image(systemName: "zzz").font(.system(size: 16, weight: .bold))
            }
        }
        .offset(y: jumped && !reduce ? -14 : 0)
        .contentShape(Rectangle())
        .sensoryFeedback(.impact(weight: .light), trigger: jumped) { _, new in new }
        .onTapGesture {
            guard animated, !reacting else { return }
            reacting = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { reacting = false }
            withAnimation(.spring(duration: 0.16)) { jumped = true }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
                withAnimation(.bouncy) { jumped = false }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name) pet, \(mood.rawValue)")
    }

    private func pixels(_ tick: Int) -> some View {
        Canvas { context, size in
            guard let spec = Sprites.catalog else { return }
            let key = spec.key(for: name)
            guard let sprite = spec.bots[key] else { return }
            let unit = min(size.width, size.height) / 12
            var colors = spec.palette.mapValues { Color(pixel: $0) }
            colors["B"] = Color(pixel: sprite.color)
            colors["D"] = Color(pixel: sprite.dark)
            func dot(_ x: Int, _ y: Int, _ code: String) {
                guard let color = colors[code] else { return }
                let box = CGRect(x: CGFloat(x) * unit, y: CGFloat(y) * unit, width: unit, height: unit)
                context.fill(Path(box), with: .color(color), style: FillStyle(antialiased: false))
            }
            let moving = mood == .working && tick % 2 == 1
            let legs = key == "dyson" && mood == .sleeping ? [] : (moving ? sprite.legs_b : sprite.legs_a)
            for (y, line) in (sprite.body + legs).enumerated() {
                for (x, code) in line.enumerated() where code != "." { dot(x, y, String(code)) }
            }
            for eye in sprite.eyes where eye.count >= 2 {
                let x = eye[0], y = eye[1]
                if mood != .sleeping && tick % 19 != 18 {
                    let code = sprite.eye_style == "light" ? "W" : "K"
                    dot(x, y, code)
                    dot(x + 1, y, code)
                    dot(x, y + 1, code)
                } else { dot(x, y + 1, "K") }
                dot(x + 1, y + 1, "K")
            }
            if key == "kc" {
                dot(6, 5, "K")
                dot(6, 4, "K")
                dot(5 + (tick % 2) * 2, 5, "K")
            }
        }
        .offset(y: mood == .working && tick % 2 == 1 ? -3 : 0)
    }
}
