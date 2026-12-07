import "./result.css";
import {PaymentResult} from "./result";

// Where Stripe sends the guest back after paying (thank-you) or leaving the payment (not charged).
export const metadata={title:"Hotel Corali | Booking",robots:{index:false,follow:false}};
export default function BookingResultPage(){return <PaymentResult/>}
