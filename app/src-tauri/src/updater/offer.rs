//! Keep the offered installer stable until the user answers.
pub(super) enum Offer<T> {
    Empty,
    Available(T),
    Installing,
    Dismissed,
}

impl<T> Offer<T> {
    pub(super) fn publish(&mut self, update: T) -> bool {
        if !matches!(self, Self::Empty) {
            return false;
        }
        *self = Self::Available(update);
        true
    }

    pub(super) fn dismiss(&mut self) {
        if !matches!(self, Self::Installing) {
            *self = Self::Dismissed;
        }
    }

    pub(super) fn take(&mut self) -> Option<T> {
        if !matches!(self, Self::Available(_)) {
            return None;
        }
        match std::mem::replace(self, Self::Installing) {
            Self::Available(update) => Some(update),
            _ => None,
        }
    }
}

#[test]
fn later_suppresses_checks_for_this_launch() {
    let mut offer = Offer::Empty;
    assert!(offer.publish(1));
    offer.dismiss();
    assert!(!offer.publish(2));
    assert_eq!(offer.take(), None);
}

#[test]
fn install_is_exclusive_and_bound_to_the_displayed_offer() {
    let mut offer = Offer::Empty;
    assert_eq!(offer.take(), None);
    assert!(offer.publish(1));
    assert!(!offer.publish(2));
    assert_eq!(offer.take(), Some(1));
    assert!(!offer.publish(2));
    assert_eq!(offer.take(), None);
}
