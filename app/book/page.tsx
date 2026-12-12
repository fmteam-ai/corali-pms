import {BookingForm} from "./booking-form";
import {PaymentReturn} from "./payment-return";
import {BookingLinkNotice} from "./link-notice";
export const metadata={title:"Book direct | Hotel Corali"};
export default function BookPage(){return <><PaymentReturn/><BookingLinkNotice/><BookingForm/></>}
